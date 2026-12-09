// Marginalia — processus principal Electron.
//
// Données (dossier userData : ~/Library/Application Support/Marginalia sur Mac,
// %APPDATA%\Marginalia sous Windows) :
//   db.json (+ db.json.bak)        base complète, écriture atomique (tmp + fsync + rename), une à la fois
//   library/<id>/<fileName>        fichiers sources des livres et des écrits
//   backups/                       sauvegardes de la base : une par jour (7 jours), avant migration de
//                                  format, avant restauration ou vidage complet ; bases illisibles mises de côté
//   diagnostic.log (+ .1)          journal local (4 Mo au plus par fichier)
//   keystore.json (+ .bak)         seulement si le chiffrement est activé (option) : enveloppes de la clé
//                                  de données (trousseau, mot de passe, clé de secours), jamais la clé en clair
//
// Fichiers ouverts depuis le Finder / le Dock (événement macOS `open-file`), ou depuis l'Explorateur
// de Windows (arguments de lancement, puis événement `second-instance` si l'app tourne déjà) : TOUS les formats acceptés, y compris les .docx, sont transmis au rendu via
// `onOpenFiles` et donc IMPORTÉS COMME LIVRES (bibliothèque). Un .docx ouvert ainsi n'est pas
// ouvert dans l'éditeur ; pour modifier un .docx en place, utiliser « Ouvrir un .docx » dans Écrire.
'use strict';

const { app, BrowserWindow, Menu, MessageChannelMain, clipboard, dialog, ipcMain, nativeTheme, net, powerMonitor, protocol, safeStorage, screen, session, shell, systemPreferences, utilityProcess, webContents } = require('electron');
const path = require('node:path');

// ── App installée : aucune porte de développement ni de test ──
// Les variables MARGINALIA_* (tests) et VITE_DEV_SERVER_URL (développement) changent le comportement de
// l'app : page chargée dans la fenêtre avec l'accès à l'API, clé et serveur de mise à jour, dossiers…
// Un programme qui les poserait (variable d'environnement de l'utilisateur) prendrait la main sur
// Marginalia et sur ce qu'elle déchiffre. Dans l'app installée, elles sont ignorées, et les options de
// débogage (--inspect, --remote-debugging-port…) ferment l'app aussitôt. Les fusibles Electron
// (package.json › build.electronFuses) ferment le reste : ELECTRON_RUN_AS_NODE, NODE_OPTIONS, app.asar
// modifié.
// Autotest de l'app empaquetée (scripts/smoke-packaged.mjs) : --mg-self-test=<rapport.json>, dans un dossier
// de données temporaire ; le rapport ne contient que des vérifications, jamais de données.
const SELF_TEST = (() => {
  const a = process.argv.find((x) => typeof x === 'string' && x.startsWith('--mg-self-test='));
  const f = a ? a.slice('--mg-self-test='.length) : '';
  return f && /\.json$/i.test(f) && path.isAbsolute(f) ? f : null;
})();
if (app.isPackaged) {
  for (const k of Object.keys(process.env)) if (k.startsWith('MARGINALIA_') || k === 'VITE_DEV_SERVER_URL') delete process.env[k];
  const DEBUG_SWITCHES = ['inspect', 'inspect-brk', 'inspect-port', 'inspect-publish-uid', 'remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins', 'js-flags'];
  if (DEBUG_SWITCHES.some((sw) => app.commandLine.hasSwitch(sw)) || process.argv.some((x) => typeof x === 'string' && /^--(inspect|remote-debugging|js-flags)/.test(x))) {
    process.exit(1);
  }
}
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const zipkit = require('./backup.cjs');
const vault = require('./vault.cjs');
const spacesKit = require('./spaces.cjs');
const wifiKit = require('./wifi.cjs');
const shareNet = require('./share-net.cjs');
const booksNetKit = require('./books-net.cjs');
const videoNetKit = require('./video-net.cjs');
const fontNames = require('./fontnames.cjs');

const DEV_URL = process.env.VITE_DEV_SERVER_URL || '';
const APP_ORIGIN = 'app://marginalia';
const DIST_DIR = path.join(__dirname, '..', 'dist');
const IMAGES = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'tif', 'tiff'];
const ACCEPTED = ['epub', 'pdf', 'docx', 'odt', 'md', 'markdown', 'txt', 'html', 'htm', ...IMAGES];
// Partage entre deux Marginalia (« .marginalia ») : accepté à l'ouverture et au sélecteur, pas dans l'import d'un dossier.
const SHARE_EXT = 'marginalia';
const ACCEPTED_OPEN = [...ACCEPTED, SHARE_EXT];
// Fichiers dérivés d'un document image (texte reconnu, copie affichable) : supprimés avec la source.
const DERIVED_FILES = ['ocr.json', 'display.jpg'];

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
// App Livres d'Apple : macOS uniquement. MARGINALIA_APPLE_BOOKS=1 l'active ailleurs pour les tests
// (faux dossiers de Livres sous un HOME temporaire, sqlite3 du système).
const APPLE_BOOKS = IS_MAC || process.env.MARGINALIA_APPLE_BOOKS === '1';
// Hauteur de la barre du haut de l'interface (--titlebar-h) : les boutons de fenêtre de Windows s'y alignent.
const TITLEBAR_H = 52;

app.setName('Marginalia');
// Confidentialité : WebRTC n'ouvre aucune connexion UDP directe (STUN/TURN échappent au filtre des
// requêtes).
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
// Pas de préchargement DNS : une balise <link rel="dns-prefetch"> glissée dans la page faisait partir de
// vraies requêtes DNS (le nom de domaine peut porter des données), que le filtre des requêtes ne voit pas.
// Seul ce réglage de Blink les coupe (mesuré avec strace, scripts/test-network-hardening.mjs) : ni
// --dns-prefetch-disable, ni --disable-features=DnsPrefetch, ni l'en-tête X-DNS-Prefetch-Control, ni un
// proxy n'y changent rien dans Electron.
app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false');
if (IS_WIN) app.setAppUserModelId('com.axelbierne.marginalia');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// Tests seulement : dossier de données isolé (sur Mac, XDG_CONFIG_HOME est ignoré ; sans cela deux
// lancements de test partageraient données et verrou d'instance unique).
if (process.env.MARGINALIA_E2E === '1' && process.env.MARGINALIA_E2E_USER_DATA) app.setPath('userData', process.env.MARGINALIA_E2E_USER_DATA);
// Autotest : dossier de données neuf et temporaire (jamais les données de l'utilisateur).
if (SELF_TEST) app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'mg-selftest-')));

// ── Instance unique ──────────────────────────────────────────
// Relancée par la mise à jour (« --updated ») : l'ancienne version peut être encore en train de se fermer
// et garder le verrou un instant ; on l'attend (au plus 10 s) au lieu de se fermer aussitôt, sinon
// l'app ne se rouvre pas après la mise à jour.
const RELAUNCHED = process.argv.includes('--updated');
let gotLock = app.requestSingleInstanceLock();
if (!gotLock && RELAUNCHED) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const until = Date.now() + 10_000; !gotLock && Date.now() < until; ) {
    Atomics.wait(pause, 0, 0, 250);
    gotLock = app.requestSingleInstanceLock();
  }
}
if (!gotLock) {
  app.quit();
}

// ── Chemins de données ───────────────────────────────────────
const userData = () => app.getPath('userData');
const dbPath = () => path.join(userData(), 'db.json');
const libraryRoot = () => path.join(userData(), 'library');
const backupsDir = () => path.join(userData(), 'backups');

// Noms interdits par Windows (quel que soit le système : une bibliothèque doit pouvoir être copiée d'un PC à un Mac).
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
function segmentOk(s) {
  return (
    typeof s === 'string' &&
    s.length > 0 &&
    s !== '.' &&
    s !== '..' &&
    !/[\\\0]/.test(s) &&
    !path.isAbsolute(s) &&
    (!IS_WIN || (!/[<>:"|?*\u0000-\u001f]/.test(s) && !/[. ]$/.test(s) && !WIN_RESERVED.test(s)))
  );
}

/** `child` est-il strictement à l'intérieur de `parent` ? (path.relative : insensible à la casse sous Windows) */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** Nom de fichier proposé dans « Enregistrer sous » : caractères et noms réservés de Windows remplacés. */
function safeDefaultName(name) {
  let base = path.basename(String(name || ''));
  if (!IS_WIN) return base;
  base = base.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (!base) base = 'Sans titre';
  if (WIN_RESERVED.test(base)) base = '_' + base;
  return base;
}

/** library/<id>/<fileName> ; fileName peut contenir des sous-dossiers, jamais de remontée. */
function libraryPath(id, fileName) {
  if (!segmentOk(id) || id.includes('/')) throw new Error('Identifiant invalide');
  const parts = String(fileName).split('/');
  if (!parts.length || !parts.every(segmentOk)) throw new Error('Nom de fichier invalide');
  const full = path.join(libraryRoot(), id, ...parts);
  if (!isInside(full, path.join(libraryRoot(), id))) throw new Error('Chemin invalide');
  return full;
}

async function writeAtomic(target, data) {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await fsp.rename(tmp, target);
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
}

const toBuffer = (data) => (Buffer.isBuffer(data) ? data : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data));

// ── Chiffrement des données (option, désactivée par défaut ; voir electron/vault.cjs) ──
// Toutes les lectures acceptent les deux formats (en-tête MGLENC1 ou fichier en clair) ; les écritures
// suivent l'état choisi (sec.ks.enabled). Données verrouillées : la clé n'est pas en mémoire, et toute
// lecture ou écriture de données est refusée (LockedError).
const E2E = process.env.MARGINALIA_E2E === '1';
const sec = {
  ks: null, // keystore.json (null : chiffrement jamais activé, ou désactivé)
  dek: null, // clé de données en mémoire (null : verrouillé, ou pas de chiffrement)
  orphan: false, // données chiffrées trouvées sans fichier de clés
  keychainFailed: false, // le trousseau n'a pas rendu la clé (mise à jour de l'app, accès refusé…)
  pending: null, // clé de secours affichée, pas encore confirmée
  failures: 0,
  nextTryAt: 0,
  lastActivity: Date.now(),
  migration: null, // { to, done, total, running, error }
  locking: false,
  lockedBy: null, // raison du dernier verrouillage pendant la session (null : lancement)
};
const needsKey = () => !!sec.ks && (!!sec.ks.enabled || !!sec.ks.migration);
const isLocked = () => sec.orphan || (needsKey() && !sec.dek);
const writeSealed = () => !!sec.ks && !!sec.ks.enabled;
// Tests de reprise (mode e2e seulement ; variables MARGINALIA_* retirées de l'app empaquetée) : arrêt
// brutal du processus à un point nommé d'une conversion, MARGINALIA_E2E_CRASH_AT=<point>[#<n>] (n-ième passage).
const CRASH_AT = E2E ? String(process.env.MARGINALIA_E2E_CRASH_AT || '') : '';
const crashHits = new Map();
function crashPoint(name) {
  if (!CRASH_AT) return;
  const [point, nth] = CRASH_AT.split('#');
  if (point !== name) return;
  const n = (crashHits.get(name) || 0) + 1;
  crashHits.set(name, n);
  if (n >= (Number(nth) || 1)) process.kill(process.pid, 'SIGKILL');
}
// Tests seulement : pannes d'entrée-sortie simulées (pas un arrêt), MARGINALIA_E2E_FAULT = liste séparée
// par des virgules de « read:<motif>[#n] » (lecture d'un fichier refusée, EBUSY), « list:<motif>[#n] »
// (dossier illisible), « tmpflip:<motif>[#n] » (un octet de la copie écrite à côté change sur le disque,
// avant sa relecture), « touch:<motif>[#n] » (fichier orphelin modifié juste avant d'être scellé),
// « slow:<motif>[#n] » (lecture ralentie : MARGINALIA_E2E_SLOW_MS, 3 s par défaut), « stall:<motif>[#n] »
// (remplacement vérifié arrêté MARGINALIA_E2E_SLOW_MS juste avant d'écrire sa copie). Sans #n : à chaque
// passage ; avec : au n-ième seulement.
const FAULTS = E2E
  ? String(process.env.MARGINALIA_E2E_FAULT || '')
      .split(',')
      .map((x) => /^(read|list|tmpflip|touch|slow|stall):([^#]+)(?:#(\d+))?$/.exec(x.trim()))
      .filter(Boolean)
      .map((m) => ({ kind: m[1], match: m[2], nth: m[3] ? Number(m[3]) : 0, seen: 0 }))
  : [];
// MARGINALIA_E2E_FAULT_FLAG : pannes actives seulement tant que ce fichier existe.
const FAULT_FLAG = E2E ? String(process.env.MARGINALIA_E2E_FAULT_FLAG || '') : '';
const SLOW_MS = E2E && /^\d+$/.test(String(process.env.MARGINALIA_E2E_SLOW_MS || '')) ? Number(process.env.MARGINALIA_E2E_SLOW_MS) : 3000;
function fault(kind, p) {
  if (FAULT_FLAG && !fs.existsSync(FAULT_FLAG)) return false;
  for (const f of FAULTS) {
    if (f.kind !== kind || !String(p).includes(f.match)) continue;
    f.seen++;
    if (!f.nth || f.seen === f.nth) return true;
  }
  return false;
}
const busyError = (p) => Object.assign(new Error(`EBUSY: resource busy or locked (simulé) : ${path.basename(String(p))}`), { code: 'EBUSY' });
/** Lecture d'un fichier de la bibliothèque (pannes simulées dans les tests). */
async function ioRead(p) {
  if (FAULTS.length && fault('read', p)) throw busyError(p);
  if (FAULTS.length && fault('slow', p)) await sleep(SLOW_MS);
  return fsp.readFile(p);
}
function encodeOut(buf) {
  if (!writeSealed()) return buf;
  if (!sec.dek) throw new vault.LockedError();
  return vault.seal(sec.dek, buf);
}
// Chiffrement activé et conversion terminée : tout fichier de données est chiffré. Un fichier en clair
// à cet endroit n'a pas été écrit par Marginalia (remplacé par quelqu'un qui a accès au disque, pour y
// glisser de fausses données sans connaître la clé) : refusé, comme un fichier chiffré altéré.
const strictSealed = () => !!sec.ks && !!sec.ks.enabled && !sec.ks.migration && !(sec.migration && sec.migration.running);
function decodeIn(buf) {
  if (!vault.isSealed(buf)) {
    // Fichier d'un espace chiffré : déjà chiffré, avec sa propre clé (voir spaces.cjs) ; rendu tel quel.
    if (spacesKit.isSealed(buf)) return buf;
    if (strictSealed()) {
      const e = new Error('Fichier en clair là où un fichier chiffré est attendu : refusé.');
      e.code = 'MG_PLAIN';
      throw e;
    }
    return buf;
  }
  if (!sec.dek) throw new vault.LockedError();
  return vault.open(sec.dek, buf);
}
const asBuffer = (d) => (typeof d === 'string' ? Buffer.from(d, 'utf8') : toBuffer(d));
/** Lit un fichier de données (déchiffré si besoin). */
async function readData(file) {
  return decodeIn(await fsp.readFile(file));
}
/** Écrit un fichier de données (chiffré si le chiffrement est activé), de façon atomique. */
async function writeData(file, data) {
  await writeAtomic(file, encodeOut(asBuffer(data)));
}
// Verrous par fichier : une écriture de l'app et la conversion (chiffrement / déchiffrement) d'un même
// fichier ne se croisent jamais.
const fileLocks = new Map();
function withFileLock(key, fn) {
  const prev = fileLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  fileLocks.set(key, tail);
  tail.then(() => fileLocks.get(key) === tail && fileLocks.delete(key));
  return run;
}

// ── Confiance des appelants IPC ──────────────────────────────
function trusted(event) {
  const url = event.senderFrame ? event.senderFrame.url : '';
  return url.startsWith(APP_ORIGIN + '/') || (DEV_URL && url.startsWith(DEV_URL));
}
// ── Journal de diagnostic (local, dans le dossier de l'app) ──
// diagnostic.log, 4 Mo au plus : au-delà, il devient diagnostic.log.1 (l'ancien .1 est remplacé).
// Chaque ligne est tronquée à 16 Ko ; rien n'est jamais envoyé hors de l'ordinateur.
const DIAG_MAX = 4 * 1024 * 1024;
const DIAG_LINE_MAX = 16 * 1024;
let diagStream = null;
let diagSize = 0;
function diagPart(p) {
  if (typeof p === 'string') return p;
  if (p instanceof Error) return p.stack || p.message;
  try {
    return JSON.stringify(p);
  } catch {
    return String(p);
  }
}
let diagPaused = false;
const diagHeld = [];
function diag(...parts) {
  try {
    let line = `${new Date().toISOString()} ${parts.map(diagPart).join(' ')}`;
    if (line.length > DIAG_LINE_MAX) line = line.slice(0, DIAG_LINE_MAX) + ' …[tronqué]';
    // Chiffrement activé : chaque ligne est chiffrée (elle peut citer un titre ou un passage).
    if (writeSealed() && sec.dek) line = vault.sealLine(sec.dek, line);
    if (diagPaused) diagHeld.push(line);
    else diagWrite(line);
  } catch {
    /* jamais bloquant */
  }
}
function diagWrite(line) {
  try {
    const f = path.join(app.getPath('userData'), 'diagnostic.log');
    if (diagStream && diagSize > DIAG_MAX) {
      diagStream.end();
      diagStream = null;
      try {
        fs.renameSync(f, f + '.1');
      } catch {
        /* déjà déplacé */
      }
    }
    if (!diagStream) {
      try {
        diagSize = fs.statSync(f).size;
        if (diagSize > DIAG_MAX) {
          fs.renameSync(f, f + '.1');
          diagSize = 0;
        }
      } catch {
        diagSize = 0; // pas encore de journal
      }
      fs.mkdirSync(path.dirname(f), { recursive: true });
      diagStream = fs.createWriteStream(f, { flags: 'a' });
      diagStream.on('error', () => (diagStream = null));
    }
    diagStream.write(line + '\n');
    diagSize += Buffer.byteLength(line) + 1;
  } catch {
    /* jamais bloquant */
  }
}
/** Suspend l'écriture du journal (conversion du fichier) ; les lignes sont gardées et écrites ensuite. */
async function pauseDiag() {
  diagPaused = true;
  const st = diagStream;
  diagStream = null;
  if (st) await new Promise((r) => st.end(r));
}
function resumeDiag() {
  diagPaused = false;
  for (const l of diagHeld.splice(0)) diagWrite(l);
}

// Exceptions non gérées du processus principal : consignées, sans fermeture brutale de l'app
// (le comportement par défaut d'Electron affiche une boîte d'erreur et peut laisser l'app à moitié morte).
process.on('uncaughtException', (err) => {
  console.error('Exception non gérée :', err);
  diag('erreur-principale', 'exception', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Promesse rejetée non gérée :', reason);
  diag('erreur-principale', 'promesse', reason instanceof Error ? reason : diagPart(reason));
});

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error('Appelant non autorisé');
    return fn(event, ...args);
  });
}
/** Canal qui touche aux données de l'utilisateur : refusé tant que Marginalia est verrouillé. */
function dataHandle(channel, fn) {
  handle(channel, (event, ...args) => {
    if (isLocked()) throw new vault.LockedError();
    return fn(event, ...args);
  });
}

// ── Avis à l'utilisateur (toasts du rendu) ───────────────────
// File d'attente : un avis émis avant que l'interface soit prête (restauration au démarrage,
// après un rechargement) lui est livré dès qu'elle s'abonne (onNotice).
const pendingNotices = [];
let noticesReady = false;
/**
 * `items` : identifiants d'éléments concernés ; le rendu met leurs titres (que ce processus ne voit pas
 * toujours) à la place de « {éléments} » dans le message.
 */
function notify(message, tone = 'info', items) {
  diag('avis', tone, message);
  pendingNotices.push(Array.isArray(items) && items.length ? { message, tone, items: items.slice(0, 20) } : { message, tone });
  deliverNotices();
}
function deliverNotices() {
  if (!noticesReady || !mainWindow || mainWindow.isDestroyed()) return;
  for (const n of pendingNotices.splice(0)) mainWindow.webContents.send('marginalia:notice', n);
}
ipcMain.on('marginalia:notices-ready', (event) => {
  if (!trusted(event)) return;
  noticesReady = true;
  deliverNotices();
});

// ── Base de données ──────────────────────────────────────────
// Sûreté des données :
//  • écriture atomique (fichier temporaire + fsync + rename) ; une seule écriture à la fois, et les
//    demandes en attente sont regroupées (seule la plus récente est écrite) ;
//  • une erreur d'écriture ne bloque jamais les suivantes (la file repart) ;
//  • sauvegardes dans backups/ (voir l'en-tête) ;
//  • au démarrage, une base illisible est mise de côté (backups/corrompue-…) et la dernière
//    sauvegarde valide est restaurée automatiquement ; l'utilisateur est prévenu.
const DAILY_KEEP = 7;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isDbObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const stamp = (d = new Date()) => d.toISOString().replace(/[:.]/g, '-');
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function frDate(ms) {
  try {
    return new Date(ms).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' });
  } catch {
    return new Date(ms).toISOString();
  }
}
/** Nombre d'éléments d'une base (somme des collections) : sert à repérer un vidage complet. */
function countItems(db) {
  let n = 0;
  for (const v of Object.values(db || {})) if (Array.isArray(v)) n += v.length;
  return n;
}

/** L'imbrication de `v` (objets et tableaux) reste sous `max` (parcours sans récursion). */
function depthOk(v, max) {
  const stack = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x === null || typeof x !== 'object') continue;
    if (d > max) return false;
    for (const y of Array.isArray(x) ? x : Object.values(x)) if (y !== null && typeof y === 'object') stack.push([y, d + 1]);
  }
  return true;
}
async function readDbFile(file) {
  let buf;
  try {
    buf = await fsp.readFile(file);
  } catch (e) {
    return { ok: false, missing: !!e && e.code === 'ENOENT', error: e };
  }
  let text;
  try {
    text = decodeIn(buf).toString('utf8');
  } catch (e) {
    // Verrouillé : surtout ne pas prendre la base pour une base endommagée.
    return { ok: false, missing: false, locked: !!e && e.code === 'MG_LOCKED', error: e };
  }
  try {
    const data = JSON.parse(text);
    if (!isDbObject(data)) throw new Error('contenu inattendu');
    // Imbrication démesurée : la base se lit, mais ne pourrait pas être transmise à l'interface (elle
    // ne se chargerait plus, à chaque lancement). Traitée comme endommagée : une sauvegarde prend le relais.
    if (!depthOk(data, 200)) throw new Error('imbrication démesurée');
    return { ok: true, data, text };
  } catch (e) {
    return { ok: false, missing: false, error: e };
  }
}

/** Garde les `keep` éléments les plus récents de backups/ commençant par `prefix` (noms horodatés). */
async function rotateBackups(prefix, keep) {
  const names = (await fsp.readdir(backupsDir()).catch(() => [])).filter((n) => n.startsWith(prefix) && !n.endsWith('.tmp')).sort();
  for (const n of names.slice(0, Math.max(0, names.length - keep))) {
    await fsp.rm(path.join(backupsDir(), n), { recursive: true, force: true }).catch(() => {});
  }
}
async function writeBackup(prefix, text, keep) {
  const file = path.join(backupsDir(), `${prefix}${stamp()}.json`);
  await writeData(file, text);
  await rotateBackups(prefix, keep);
  diag('sauvegarde', path.basename(file));
  return file;
}
/** Sauvegarde quotidienne (une par jour, 7 jours) de la dernière base valide sur le disque. */
let dailyDone = null;
async function dailyBackup(text) {
  const day = localDay();
  if (dailyDone === day) return;
  const file = path.join(backupsDir(), `quotidienne-${day}.json`);
  if (!fs.existsSync(file)) {
    if (text == null) {
      const r = await readDbFile(dbPath());
      if (!r.ok) return;
      text = r.text;
    }
    await writeData(file, text);
    await rotateBackups('quotidienne-', DAILY_KEEP);
    diag('sauvegarde', path.basename(file));
  }
  dailyDone = day;
}

// État de la base chargée (version de format, taille) et chemins .docx externes autorisés.
let loadedVersion = null;
let migrationBackupDone = false;
let lastItemCount = 0;
let savesBlocked = false; // restauration en cours : les écritures de l'ancienne page sont ignorées
// .docx de l'utilisateur que Marginalia peut réécrire (⌘S d'un écrit lié) : ceux qu'il a choisis dans
// « Ouvrir un .docx ». La liste est tenue ICI, dans un fichier à part que seul ce processus écrit ; elle
// ne vient pas de la base (écrite par la page) : une page détournée ne peut pas y ajouter un chemin.
const externalAllowed = new Set();
const externalFile = () => path.join(userData(), 'docx-ouverts.json');
const EXTERNAL_MAX = 5000;
let externalLoaded = false;
function loadExternalAllowed(dbText) {
  if (externalLoaded) return;
  externalLoaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(externalFile(), 'utf8'));
    if (Array.isArray(j.paths)) for (const f of j.paths.slice(-EXTERNAL_MAX)) if (typeof f === 'string' && path.isAbsolute(f)) externalAllowed.add(path.resolve(f));
    return;
  } catch {
    /* absent : première ouverture de cette version */
  }
  // Une seule fois, à la mise à jour : les écrits déjà liés à un .docx (base d'avant, écrite par
  // l'utilisateur lui-même) gardent leur enregistrement direct.
  for (const m of String(dbText || '').matchAll(/"externalPath":("(?:[^"\\]|\\.)*")/g)) {
    try {
      const f = JSON.parse(m[1]);
      if (typeof f === 'string' && path.isAbsolute(f) && path.extname(f).toLowerCase() === '.docx') externalAllowed.add(path.resolve(f));
    } catch {
      /* chaîne illisible */
    }
  }
  saveExternalAllowed();
}
function saveExternalAllowed() {
  const paths = [...externalAllowed].slice(-EXTERNAL_MAX);
  writeAtomic(externalFile(), Buffer.from(JSON.stringify({ v: 1, paths }), 'utf8')).catch((e) => diag('docx', 'liste des fichiers ouverts non enregistrée', e && e.message));
}
function onDbLoaded(r) {
  loadedVersion = r.data.version ?? null;
  migrationBackupDone = false;
  lastItemCount = countItems(r.data);
  loadExternalAllowed(r.text);
  dailyBackup(r.text).catch((e) => diag('sauvegarde', 'quotidienne impossible', e && e.message));
}

async function loadDbSafely() {
  savesBlocked = false; // nouvelle page : elle repart de la base du disque
  const main = await readDbFile(dbPath());
  if (main.locked) throw main.error;
  if (main.ok) {
    onDbLoaded(main);
    return main.data;
  }
  if (main.missing && !fs.existsSync(dbPath() + '.bak')) {
    loadExternalAllowed(''); // premier lancement : liste vide, jamais amorcée plus tard depuis la base
    return null;
  }
  if (!main.missing) diag('base', 'illisible', (main.error && main.error.message) || main.error);
  // Candidats : copie .bak, puis sauvegardes du plus récent au plus ancien.
  const candidates = [dbPath() + '.bak'];
  const found = [];
  for (const n of await fsp.readdir(backupsDir()).catch(() => [])) {
    if (!n.endsWith('.json') || n.startsWith('corrompue-')) continue;
    const f = path.join(backupsDir(), n);
    const st = await fsp.stat(f).catch(() => null);
    if (st && st.isFile()) found.push({ f, m: st.mtimeMs });
  }
  candidates.push(...found.sort((a, b) => b.m - a.m).map((x) => x.f));
  // La base illisible n'est jamais effacée : elle est mise de côté pour examen.
  let aside = null;
  if (!main.missing) {
    try {
      await fsp.mkdir(backupsDir(), { recursive: true });
      aside = path.join(backupsDir(), `corrompue-${stamp()}.json`);
      await fsp.rename(dbPath(), aside);
      await rotateBackups('corrompue-', 5);
    } catch (e) {
      diag('base', 'mise de côté impossible', e && e.message);
      aside = null;
    }
  }
  for (const f of candidates) {
    const r = await readDbFile(f);
    if (!r.ok) continue;
    const st = await fsp.stat(f).catch(() => null);
    await writeData(dbPath(), r.text);
    // Base reprise d'une copie (plus ancienne) : ses capsules peuvent précéder le repère des générations,
    // sans que personne ait rien remis en place. Comme pour une restauration, le repère est mis de côté
    // (gardé, renommé) ; il est refait au prochain déverrouillage.
    await fsp.rename(anchorFile(), `${anchorFile()}.avant-reprise-${stamp()}`).catch((e) => e && e.code !== 'ENOENT' && diag('espaces', 'repère non mis de côté', e.message));
    onDbLoaded(r);
    diag('base', 'restauree depuis', path.basename(f), st ? new Date(st.mtimeMs).toISOString() : '');
    // Toujours dit, base absente comprise : une reprise silencieuse depuis une copie plus ancienne
    // ressemblerait à un retour en arrière voulu (le repère des générations vient d'être mis de côté).
    notify(
      `La base de Marginalia était ${main.missing ? 'absente' : 'illisible'} : la sauvegarde du ${st ? frDate(st.mtimeMs) : 'dernier enregistrement'} a été restaurée automatiquement. ` +
        (main.missing
          ? 'Les modifications faites depuis ont pu être perdues. Si vous n’avez rien supprimé vous-même, vérifiez vos derniers écrits et vos espaces chiffrés.'
          : 'Les toutes dernières modifications ont pu être perdues ; la base endommagée est conservée dans le dossier « backups ».'),
      'error',
    );
    return r.data;
  }
  if (!main.missing) {
    notify(
      'La base de Marginalia était illisible et aucune sauvegarde valide n’a été trouvée. ' +
        (aside ? 'Elle est conservée dans le dossier « backups » ; ' : '') +
        'Marginalia démarre avec une bibliothèque vide (vos fichiers de livres sont toujours sur le disque).',
      'error',
    );
  }
  return null;
}

dataHandle('marginalia:loadDb', async () => {
  try {
    return absorbSpaces(await loadDbSafely());
  } catch (e) {
    diag('base', 'chargement', e);
    throw e;
  }
});

// File d'écriture : une seule écriture à la fois ; seule la demande la plus récente est écrite.
const TEST_SAVE_DELAY = Number(process.env.MARGINALIA_TEST_SAVE_DELAY_MS) || 0;
let saveChain = Promise.resolve();
let saveSeq = 0;
let savedSeq = 0;
let latestSave = null;
let lastSaveError = 0;

async function writeDbNow({ json, meta }) {
  if (TEST_SAVE_DELAY) await sleep(TEST_SAVE_DELAY);
  const target = dbPath();
  const needDaily = dailyDone !== localDay();
  const migrating = loadedVersion != null && meta.version != null && meta.version !== loadedVersion && !migrationBackupDone;
  const wiping = meta.items === 0 && lastItemCount > 0;
  if (needDaily || migrating || wiping) {
    const cur = await readDbFile(target);
    if (cur.ok) {
      if (migrating) await writeBackup(`avant-migration-v${String(loadedVersion).replace(/[^\w.-]/g, '')}-`, cur.text, 5);
      if (wiping) await writeBackup('avant-vidage-', cur.text, 3);
      if (needDaily) await dailyBackup(cur.text);
    }
    if (migrating) migrationBackupDone = true;
  }
  try {
    await fsp.copyFile(target, target + '.bak');
  } catch (e) {
    if (e.code !== 'ENOENT') diag('base', 'copie .bak', e.message);
  }
  await writeData(target, json);
  if (meta.items != null) lastItemCount = meta.items;
}

function queueSave(json, meta) {
  const seq = ++saveSeq;
  latestSave = { json, meta };
  const run = saveChain
    .catch(() => {})
    .then(async () => {
      if (savedSeq >= seq) return; // déjà couvert par une écriture plus récente
      const upTo = saveSeq;
      const job = latestSave;
      try {
        await writeDbNow(job);
      } catch (e) {
        if (Date.now() - lastSaveError > 10000) diag('base', 'ecriture impossible', e && e.message);
        lastSaveError = Date.now();
        throw e;
      }
      savedSeq = Math.max(savedSeq, upTo);
    });
  saveChain = run;
  return run;
}
/** Attend la fin des écritures en cours (au plus `timeout` ms). */
const waitSaves = (timeout = 15000) => Promise.race([saveChain.catch(() => {}), sleep(timeout)]);

dataHandle('marginalia:saveDb', (_e, payload, meta, extra) => {
  if (savesBlocked) {
    diag('base', 'ecriture ignoree (restauration en cours)');
    return undefined;
  }
  if (typeof payload === 'string') {
    if (payload.length < 2 || payload[0] !== '{') throw new Error('Base invalide');
    const m = isDbObject(meta) ? meta : {};
    return saveWithSpaces(
      payload,
      {
        version: typeof m.version === 'number' || typeof m.version === 'string' ? m.version : null,
        items: Number.isFinite(m.items) ? m.items : null,
      },
      extra,
    );
  }
  if (!isDbObject(payload)) throw new Error('Base invalide');
  return saveWithSpaces(JSON.stringify(payload), { version: payload.version ?? null, items: countItems(payload) }, extra);
});

// ── Vidage du rendu (fermeture, export, restauration) ────────
// Le rendu diffère ses écritures (≤ 2 s) : avant de fermer la fenêtre ou de copier la base, on lui
// demande d'écrire tout de suite ce qui attend, puis on attend la file d'écriture.
const flushReady = new Set();
const flushWaiters = new Map();
let flushSeq = 0;
ipcMain.on('marginalia:flush-ready', (event) => {
  if (trusted(event)) flushReady.add(event.sender.id);
});
ipcMain.on('marginalia:flush-done', (_event, id) => {
  const w = flushWaiters.get(id);
  if (w) {
    flushWaiters.delete(id);
    w(true);
  }
});
function flushRenderer(win, timeout = 3000) {
  if (!win || win.isDestroyed()) return Promise.resolve(false);
  const wc = win.webContents;
  if (wc.isDestroyed() || wc.isCrashed() || !flushReady.has(wc.id)) return Promise.resolve(false);
  const id = ++flushSeq;
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      flushWaiters.delete(id);
      diag('base', 'le rendu n’a pas confirmé son dernier enregistrement');
      resolve(false);
    }, timeout);
    flushWaiters.set(id, (v) => {
      clearTimeout(t);
      resolve(v);
    });
    wc.send('marginalia:flush-request', id);
  });
}
async function flushAll() {
  await Promise.all(BrowserWindow.getAllWindows().map((w) => flushRenderer(w)));
  await waitSaves();
}

// ── Confidentialité : chiffrement et verrouillage (options) ──
// Niveau 1 « chiffrement transparent » : la clé de données (DEK) est protégée par le trousseau du
// système (safeStorage : Trousseau sur Mac, DPAPI de la session sous Windows) et débloquée au lancement,
// sans rien demander. Niveau 2 « verrouillage » : la DEK n'est plus rendue par le trousseau seul ; il
// faut le mot de passe (ou la clé de secours ; ou Touch ID si l'utilisateur l'a activé, qui libère alors
// la copie du trousseau). Dans les deux cas, une clé de secours est créée et montrée une seule fois.
const ksPath = () => path.join(userData(), 'keystore.json');
const FAKE_SAFE = E2E && process.env.MARGINALIA_E2E_FAKE_SAFESTORAGE === '1';
const FAKE_TOUCH = E2E && process.env.MARGINALIA_E2E_FAKE_TOUCHID === '1';
const FAKE_KEYCHAIN_FAIL = E2E && process.env.MARGINALIA_E2E_KEYCHAIN_FAIL === '1';
const TEST_AUTOLOCK_MS = E2E ? Number(process.env.MARGINALIA_E2E_AUTOLOCK_MS) || 0 : 0;
const TEST_CRASH_AFTER = E2E ? Number(process.env.MARGINALIA_E2E_MIGRATION_CRASH_AFTER) || 0 : 0;
const AUTOLOCK_CHOICES = [0, 5, 15, 30, 60];
// Tests uniquement (MARGINALIA_E2E=1) : un « trousseau » simulé, la clé de test étant fixe.
const FAKE_KEY = crypto.createHash('sha256').update('marginalia-e2e-faux-trousseau').digest();

async function readKeystore() {
  for (const f of [ksPath(), ksPath() + '.bak']) {
    try {
      const ks = JSON.parse(await fsp.readFile(f, 'utf8'));
      if (ks && ks.format === 1 && typeof ks.keyId === 'string' && ks.recovery) {
        if (f !== ksPath()) diag('securite', 'fichier de clés principal illisible : copie .bak utilisée');
        return ks;
      }
    } catch {
      /* absent ou illisible : copie suivante */
    }
  }
  return null;
}
async function saveKeystore(ks) {
  ks.updatedAt = new Date().toISOString();
  const text = JSON.stringify(ks, null, 2);
  await writeAtomic(ksPath(), text);
  await writeAtomic(ksPath() + '.bak', text);
}
async function deleteKeystore() {
  await fsp.rm(ksPath(), { force: true });
  await fsp.rm(ksPath() + '.bak', { force: true });
}

const systemName = () => (IS_MAC ? 'le trousseau de macOS' : IS_WIN ? 'votre session Windows (DPAPI)' : 'le trousseau du système');
/**
 * Le trousseau du système peut-il protéger la clé ? (Linux : seulement avec un vrai trousseau.)
 * `probe` = false (affichage de l'état) : sur Mac et Windows, on n'interroge PAS safeStorage —
 * sur Mac, le premier appel ouvre le trousseau (et peut demander une autorisation, ou rester
 * bloqué si le trousseau est verrouillé). Le trousseau n'est consulté qu'au moment de s'en servir.
 */
function systemStore(probe = true) {
  if (FAKE_SAFE) return { ok: true, name: systemName() };
  if (!probe && (IS_MAC || IS_WIN)) return { ok: true, name: systemName() };
  try {
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, reason: 'Le trousseau du système n’est pas disponible.' };
    if (process.platform === 'linux') {
      const b = safeStorage.getSelectedStorageBackend();
      if (b === 'basic_text' || b === 'unknown') {
        return { ok: false, reason: 'Aucun trousseau sécurisé (GNOME Keyring, KWallet) n’est disponible : la clé ne pourrait pas y être rangée en sûreté.' };
      }
    }
    return { ok: true, name: systemName() };
  } catch (e) {
    return { ok: false, reason: 'Le trousseau du système n’est pas disponible (' + ((e && e.message) || e) + ').' };
  }
}
function systemWrap(dek) {
  if (FAKE_SAFE) return 'fake:' + vault.seal(FAKE_KEY, dek).toString('base64');
  return safeStorage.encryptString(dek.toString('base64')).toString('base64');
}
function systemUnwrap(s) {
  if (FAKE_KEYCHAIN_FAIL) throw new Error('trousseau indisponible (test)');
  if (FAKE_SAFE) {
    if (!String(s).startsWith('fake:')) throw new Error('enveloppe inconnue');
    return vault.open(FAKE_KEY, Buffer.from(String(s).slice(5), 'base64'));
  }
  return Buffer.from(safeStorage.decryptString(Buffer.from(String(s), 'base64')), 'base64');
}
function touchIdAvailable() {
  if (FAKE_TOUCH) return true;
  if (!IS_MAC) return false;
  try {
    return systemPreferences.canPromptTouchID();
  } catch {
    return false;
  }
}

/** Installe la clé de données en mémoire après vérification (empreinte). */
function setDek(dek) {
  if (!sec.ks || vault.keyId(dek) !== sec.ks.keyId) {
    vault.wipe(dek);
    throw new Error('Clé inattendue');
  }
  if (sec.dek && sec.dek !== dek) vault.wipe(sec.dek);
  sec.dek = dek;
  sec.failures = 0;
  sec.nextTryAt = 0;
  sec.keychainFailed = false;
  sec.lockedBy = null;
  sec.lastActivity = Date.now();
  buildMenu();
}

async function initSecurity() {
  sec.ks = await readKeystore();
  if (!sec.ks) {
    // Base chiffrée sans fichier de clés : on ne la prend surtout pas pour une base endommagée.
    try {
      const fh = await fsp.open(dbPath(), 'r');
      const head = Buffer.alloc(64);
      try {
        await fh.read(head, 0, 64, 0);
      } finally {
        await fh.close();
      }
      if (vault.isSealed(head)) {
        sec.orphan = true;
        diag('securite', 'données chiffrées sans fichier de clés (keystore.json)');
      }
    } catch {
      /* pas de base */
    }
    return;
  }
  if (!needsKey()) return;
  if (!sec.ks.lock.enabled && sec.ks.system) {
    try {
      setDek(systemUnwrap(sec.ks.system));
      diag('securite', 'clé débloquée par le trousseau');
    } catch (e) {
      sec.keychainFailed = true;
      diag('securite', 'le trousseau n’a pas rendu la clé', e && e.message);
    }
  } else if (!sec.ks.lock.enabled) sec.keychainFailed = true;
  if (sec.dek && sec.ks.migration) runMigration(sec.ks.migration.to);
}

function securityStatus() {
  const ks = sec.ks;
  const locked = isLocked();
  const m = sec.migration;
  return {
    available: true,
    platform: process.platform,
    // Sans chiffrement actif, l'état ne touche pas au trousseau (aucune invite au lancement).
    system: systemStore(!!(ks && ks.enabled)),
    touchIdAvailable: touchIdAvailable(),
    encrypted: !!ks && !!ks.enabled,
    lock: !!ks && !!ks.lock.enabled,
    hasPassword: !!ks && !!ks.password,
    touchId: !!ks && !!ks.lock.enabled && !!ks.lock.touchId && !!ks.system,
    autoLockMinutes: ks ? ks.lock.autoLockMinutes : 15,
    lockOnSleep: ks ? ks.lock.lockOnSleep !== false : true,
    locked,
    lockReason: !locked ? null : sec.orphan ? 'orphan' : ks.lock.enabled ? 'lock' : 'keychain',
    lockedBy: locked ? sec.lockedBy : null,
    migration: m
      ? { to: m.to, done: m.done, total: m.total, running: m.running, error: m.error, finished: !!m.finished }
      : ks && ks.migration
        ? { to: ks.migration.to, done: 0, total: 0, running: false, error: null, finished: false }
        : null,
    recoveryCreatedAt: ks && ks.recovery ? ks.recovery.createdAt || ks.createdAt || null : null,
    waitMs: Math.max(0, sec.nextTryAt - Date.now()),
  };
}
function broadcastSecurity() {
  const st = securityStatus();
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:security-progress', st);
}

// ── Conversion des fichiers (chiffrer / déchiffrer), reprise possible ──
/** Exécute `fn` dans la file d'écriture de la base (aucune écriture de la base en même temps). */
function inSaveChain(fn) {
  const run = saveChain.catch(() => {}).then(fn);
  saveChain = run;
  return run;
}
async function listDataFiles() {
  const out = [{ full: dbPath(), kind: 'base' }, { full: dbPath() + '.bak', kind: 'base' }];
  for (const f of await zipkit.listFiles(backupsDir())) if (!f.rel.endsWith('.tmp')) out.push({ full: f.full, kind: 'base' });
  for (const f of await zipkit.listFiles(libraryRoot())) if (!f.rel.endsWith('.tmp')) out.push({ full: f.full, kind: 'library' });
  const log = path.join(userData(), 'diagnostic.log');
  out.push({ full: log, kind: 'log' }, { full: log + '.1', kind: 'log' });
  return out;
}
/**
 * Un fichier vers le format `to` : écrit à côté (fichier temporaire + fsync), relu et vérifié
 * (empreinte SHA-256 du contenu en clair), dates conservées, puis renommé à la place de l'original.
 * Renvoie true si le fichier a été converti.
 */
async function transformFile(file, to) {
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) return false;
  const buf = await fsp.readFile(file);
  if (spacesKit.isSealed(buf)) return false; // espace chiffré : garde sa propre clé
  const sealed = vault.isSealed(buf);
  if ((to === 'encrypted') === sealed) return false;
  const plain = sealed ? vault.open(sec.dek, buf) : buf;
  const out = to === 'encrypted' ? vault.seal(sec.dek, plain) : plain;
  const digest = vault.sha256(plain);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(out);
      await fh.sync();
    } finally {
      await fh.close();
    }
    const back = await fsp.readFile(tmp);
    const check = to === 'encrypted' ? vault.open(sec.dek, back) : back;
    if (!vault.sha256(check).equals(digest)) throw new Error('vérification de la copie convertie échouée');
    await fsp.utimes(tmp, st.atime, st.mtime);
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw new Error(`${path.relative(userData(), file)} : ${(e && e.message) || e}`);
  }
  return true;
}
/** Journal de diagnostic : converti ligne par ligne (il reste lisible pour l'export). */
async function transformLog(file, to) {
  if (!fs.existsSync(file)) return false;
  await pauseDiag();
  try {
    const text = await fsp.readFile(file, 'utf8');
    let changed = false;
    const out = text.split('\n').map((l) => {
      if (!l) return l;
      const sealed = vault.isSealedLine(l);
      if (to === 'encrypted' && !sealed) {
        changed = true;
        return vault.sealLine(sec.dek, l);
      }
      if (to === 'plain' && sealed) {
        changed = true;
        try {
          return vault.openLine(sec.dek, l);
        } catch {
          return '[ligne chiffrée illisible]';
        }
      }
      return l;
    });
    if (changed) await writeAtomic(file, out.join('\n'));
    return changed;
  } finally {
    resumeDiag();
  }
}
function runMigration(to) {
  if (sec.migration && sec.migration.running) return sec.migration.promise;
  const m = { to, done: 0, total: 0, running: true, error: null };
  sec.migration = m;
  let lastSent = 0;
  const progress = (force) => {
    if (!force && Date.now() - lastSent < 120) return;
    lastSent = Date.now();
    broadcastSecurity();
  };
  m.promise = (async () => {
    diag('securite', to === 'encrypted' ? 'chiffrement des fichiers : début' : 'déchiffrement des fichiers : début');
    let converted = 0;
    let clean = false;
    try {
      // Passes successives : un fichier écrit pendant la conversion dans l'ancien format est repris.
      for (let pass = 0; pass < 3; pass++) {
        const files = await listDataFiles();
        m.total = files.length;
        m.done = 0;
        progress(true);
        let changed = 0;
        for (const f of files) {
          if (TEST_CRASH_AFTER && converted >= TEST_CRASH_AFTER) {
            diag('securite', 'arrêt brutal simulé (test)');
            process.exit(70);
          }
          const job = () => (f.kind === 'log' ? transformLog(f.full, to) : transformFile(f.full, to));
          const did = f.kind === 'library' ? await withFileLock(f.full, job) : await inSaveChain(job);
          if (did) {
            changed++;
            converted++;
          }
          m.done++;
          progress(false);
        }
        // Une passe sans aucune conversion vaut vérification : chaque fichier a été relu dans le bon format.
        if (!changed) {
          clean = true;
          break;
        }
      }
      if (!clean) throw new Error('des fichiers ont encore changé pendant la conversion : réessayez');
      if (to === 'plain') {
        await deleteKeystore();
        vault.wipe(sec.dek);
        sec.dek = null;
        sec.ks = null;
      } else {
        sec.ks.migration = null;
        await saveKeystore(sec.ks);
      }
      diag('securite', to === 'encrypted' ? 'chiffrement terminé' : 'déchiffrement terminé', { fichiers: converted });
      m.running = false;
      m.finished = true;
      buildMenu();
      progress(true);
    } catch (e) {
      m.running = false;
      m.error = String((e && e.message) || e);
      diag('securite', 'conversion interrompue', m.error);
      progress(true);
    }
  })();
  return m.promise;
}

// ── Verrouillage ─────────────────────────────────────────────
async function lockNow(reason) {
  if (!sec.ks || !sec.ks.lock.enabled || !sec.dek || sec.locking) return false;
  if (sec.migration && sec.migration.running) return false; // reprise après la conversion
  sec.locking = true;
  try {
    // Les modifications en attente sont écrites (chiffrées) avant d'oublier la clé, celles des espaces
    // chiffrés comprises (file des espaces vidée). Pas vidée à la borne : le verrouillage est reporté (la
    // personne est prévenue, nouvel essai dans quelques secondes) plutôt que de faire échouer un
    // enregistrement faute de clé.
    await flushAll();
    if (!(await drainSpaceChain(DRAIN_MS))) {
      upkeep.halted = false;
      diag('securite', 'verrouillage reporté : enregistrement d’un espace en cours', reason);
      notify('Verrouillage reporté de quelques secondes : un enregistrement d’un espace chiffré n’est pas terminé.', 'info');
      setTimeout(() => lockNow(reason).catch((e) => diag('securite', 'verrouillage', e && e.message)), 5000).unref?.();
      return false;
    }
    if (sp.unlocked.size) await flushAll(); // le rendu confirme ce qui attendait derrière l'entretien
    await waitSaves();
    await Promise.all([...fileLocks.values()]);
    wifiReceiver.stop('locked');
    wifiSender.stop('locked');
    shareSender.stop('locked');
    shareReceiver.cancel('locked');
    collabHost.stop('locked');
    collabGuest.leave();
    lockAllSpaces();
    vault.wipe(sec.dek);
    sec.dek = null;
    sec.lockedBy = reason;
    diag('securite', 'verrouillage', reason);
    buildMenu();
    // La page repart de zéro dans un processus neuf : l'ancien rendu (données, mot de passe saisi) meurt.
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed()) continue;
      if (w === mainWindow) freshRenderer(w, 'verrouillage').catch((e) => diag('fenetre', 'remplacement du rendu', e && e.message));
      else w.webContents.reload();
    }
    return true;
  } finally {
    sec.locking = false;
  }
}
function autoLockMs() {
  if (!sec.ks || !sec.ks.lock.enabled || !sec.ks.lock.autoLockMinutes) return 0;
  return TEST_AUTOLOCK_MS || sec.ks.lock.autoLockMinutes * 60000;
}
// Espaces chiffrés : verrouillés d'office à la mise en veille, au verrouillage de l'écran et après
// 15 minutes d'inactivité, que le verrouillage de l'app soit activé ou non. Comme à la main : c'est le
// rendu qui verrouille (il enregistre d'abord ce qui attend, et garde ouvert un espace qu'il n'a pas pu
// enregistrer) ; la demande est renouvelée tant qu'un espace reste ouvert.
const SPACES_AUTOLOCK_MS = (E2E && Number(process.env.MARGINALIA_E2E_SPACES_AUTOLOCK_MS)) || 15 * 60000;
const spacesAuto = { why: null, askedAt: 0 };
function requestSpacesLock(why) {
  if (!sp.unlocked.size) return;
  if (!spacesAuto.why) spacesAuto.askedAt = 0;
  spacesAuto.why = why;
  trySpacesLock();
}
function trySpacesLock() {
  if (!spacesAuto.why) return;
  if (!sp.unlocked.size) {
    spacesAuto.why = null;
    return;
  }
  // Pas au milieu d'une conversion des données, d'une opération sur un espace (chiffrer, enregistrer)
  // ou d'un verrouillage de l'app : la demande attend.
  if ((sec.migration && sec.migration.running) || secrets.busy || sec.locking) return;
  const win = mainWindow;
  if (!win || win.isDestroyed() || !flushReady.has(win.webContents.id)) return;
  if (Date.now() - spacesAuto.askedAt < 10000) return;
  spacesAuto.askedAt = Date.now();
  diag('espaces', 'verrouillage automatique', spacesAuto.why);
  win.webContents.send('marginalia:spaces-autolock', spacesAuto.why);
}
function startAutoLock() {
  setInterval(
    () => {
      const ms = autoLockMs();
      if (ms && sec.dek && Date.now() - sec.lastActivity >= ms) lockNow('inactivite').catch((e) => diag('securite', 'verrouillage', e && e.message));
      if (sp.unlocked.size && Date.now() - Math.max(sec.lastActivity, sp.unlockedAt) >= SPACES_AUTOLOCK_MS) requestSpacesLock('inactivite');
      trySpacesLock();
    },
    TEST_AUTOLOCK_MS || (E2E && process.env.MARGINALIA_E2E_SPACES_AUTOLOCK_MS) ? 250 : 5000,
  ).unref?.();
  const onSleep = (why) => {
    const appLock = !!sec.ks && sec.ks.lock.enabled && sec.ks.lock.lockOnSleep !== false && !!sec.dek;
    // Verrouillage de l'app à la veille : il verrouille aussi les espaces (après avoir tout enregistré).
    if (appLock) lockNow(why).catch((e) => diag('securite', 'verrouillage', e && e.message));
    else requestSpacesLock(why);
  };
  powerMonitor.on('suspend', () => onSleep('veille'));
  powerMonitor.on('lock-screen', () => onSleep('ecran-verrouille'));
}
ipcMain.on('marginalia:security-activity', (event) => {
  if (trusted(event)) sec.lastActivity = Date.now();
});
function lockMenuItem() {
  const on = !!sec.ks && sec.ks.lock.enabled && !!sec.dek;
  return { label: 'Verrouiller maintenant', accelerator: 'CmdOrCtrl+Shift+L', enabled: on, click: () => lockNow('menu').catch((e) => diag('securite', 'verrouillage', e && e.message)) };
}

// ── Questions posées à l'interface (mot de passe d'une archive chiffrée) ──
const asks = new Map();
let askSeq = 0;
function askRenderer(payload) {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!win) return Promise.resolve(null);
  const id = ++askSeq;
  return new Promise((resolve) => {
    asks.set(id, resolve);
    win.webContents.send('marginalia:security-ask', { id, ...payload });
    win.once('closed', () => asks.has(id) && (asks.delete(id), resolve(null)));
  });
}

// ── Opérations (canal « marginalia:security ») ───────────────
const fail = (error) => ({ ok: false, error });
const validDelay = (v, dflt) => (AUTOLOCK_CHOICES.includes(Number(v)) ? Number(v) : dflt);
function requireUnlocked() {
  if (isLocked()) throw new vault.LockedError();
}
/** Délai croissant après trois échecs (1 s, 2 s, 4 s… 30 s au plus). */
function attemptWait() {
  return Math.max(0, sec.nextTryAt - Date.now());
}
function noteFailure() {
  sec.failures++;
  if (sec.failures >= 3) sec.nextTryAt = Date.now() + Math.min(30000, 1000 * 2 ** (sec.failures - 3));
  diag('securite', 'déverrouillage refusé', { essais: sec.failures });
}
/**
 * Vérifie le mot de passe actuel (sans changer l'état). `pw` : poignée d'un secret déposé par le rendu
 * dans le processus des secrets (voir secretsStart) ; ce processus-ci ne voit que l'empreinte de la clé.
 */
async function passwordOk(pw) {
  if (!sec.ks || !sec.ks.password) return false;
  const wait = attemptWait();
  if (wait) await sleep(wait);
  const h = handleOf(pw);
  let good = false;
  if (h) {
    try {
      const r = await secretsCall('vUnwrap', { h, w: sec.ks.password, idOnly: true });
      good = !!r.ok && r.keyId === sec.ks.keyId;
    } catch (e) {
      diag('securite', 'vérification', e && e.message);
    }
  }
  if (!good) noteFailure();
  else {
    sec.failures = 0;
    sec.nextTryAt = 0;
  }
  return good;
}
/** Nouveau mot de passe déposé : refusé (message) ou accepté (null), sans le voir. */
async function lockPasswordError(ref) {
  const h = handleOf(ref);
  if (!h) throw new Error(`Le mot de passe doit compter au moins ${vault.PASSWORD_MIN} caractères.`);
  const r = await secretsCall('checkNew', { h });
  return r.ok ? null : r.error;
}
/** Enveloppe de `dek` par le nouveau mot de passe déposé (calculée dans le processus des secrets). */
async function wrapLockPassword(ref, dek) {
  const key = exactBytes(dek);
  const r = await secretsCallWiping('vWrap', { h: handleOf(ref), key }, key);
  if (!r.ok) throw new Error(r.error);
  return r.envelope;
}
function takePending(token, kind) {
  const p = sec.pending;
  if (!p || p.token !== token || p.kind !== kind || p.expires < Date.now()) throw new Error('Cette clé de secours a expiré : recommencez.');
  sec.pending = null;
  return p;
}
function newPending(kind, dek) {
  if (sec.pending && sec.pending.dek && sec.pending.dek !== sec.dek) vault.wipe(sec.pending.dek);
  sec.pending = { kind, token: crypto.randomBytes(16).toString('hex'), recoveryKey: vault.newRecoveryKey(), dek, expires: Date.now() + 60 * 60000 };
  return { token: sec.pending.token, recoveryKey: sec.pending.recoveryKey };
}
const lockOptions = (o, prev) => ({
  enabled: true,
  touchId: !!o.touchId && touchIdAvailable() && systemStore().ok,
  autoLockMinutes: validDelay(o.autoLockMinutes, prev ? prev.autoLockMinutes : 15),
  lockOnSleep: o.lockOnSleep !== false,
});

const RECOVERY_HTML = (key) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Clé de secours Marginalia</title>
<style>
  @page { size: A4; margin: 22mm; }
  body { font-family: -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif; color: #1d1a15; }
  h1 { font-family: Georgia, 'Times New Roman', serif; font-weight: 400; font-size: 30px; margin: 0 0 6px; }
  .sub { color: #4a443a; font-size: 13px; margin: 0 0 28px; }
  .key { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 24px; letter-spacing: 0.06em; padding: 22px 24px; border: 1.5px solid #1d1a15; border-radius: 12px; text-align: center; }
  ul { font-size: 13px; line-height: 1.6; color: #4a443a; padding-left: 18px; margin-top: 28px; }
  .date { margin-top: 36px; font-size: 12px; color: #7a7266; }
</style></head><body>
<h1>Clé de secours — Marginalia</h1>
<p class="sub">Elle permet de retrouver vos données si vous oubliez votre mot de passe ou si cet ordinateur ne rend plus la clé.</p>
<div class="key">${key}</div>
<ul>
  <li>Rangez cette feuille en lieu sûr, loin de l’ordinateur (et ne la photographiez pas).</li>
  <li>Toute personne qui la possède, avec une copie de vos fichiers, peut lire vos données.</li>
  <li>Sans mot de passe ni clé de secours, vos données sont définitivement illisibles.</li>
</ul>
<p class="date">Créée le ${frDate(Date.now())}</p>
</body></html>`;

async function renderRecoveryPdf(html) {
  const win = new BrowserWindow({ show: false, width: 794, height: 1123, webPreferences: { offscreen: true, javascript: false, sandbox: true, contextIsolation: true } });
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    return await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

const securityOps = {
  status: async () => securityStatus(),

  async unlockPassword({ password }) {
    if (!sec.ks || !sec.ks.password || !isLocked()) return fail('Rien à déverrouiller.');
    const wait = attemptWait();
    if (wait) await sleep(wait);
    // Le mot de passe est resté dans le processus des secrets (déposé par le rendu) : seule la clé revient.
    const h = handleOf(password);
    const r = h ? await secretsCall('vUnwrap', { h, w: sec.ks.password }).catch(() => null) : null;
    const dek = r && r.ok ? Buffer.from(bufOf(r.key)) : null;
    if (r && r.key) r.key.fill(0);
    if (!dek || vault.keyId(dek) !== sec.ks.keyId) {
      vault.wipe(dek);
      noteFailure();
      return fail('Mot de passe incorrect.');
    }
    setDek(dek);
    diag('securite', 'déverrouillé (mot de passe)');
    if (sec.ks.migration) runMigration(sec.ks.migration.to);
    return { ok: true };
  },

  async unlockRecovery({ recoveryKey, newPassword }) {
    if (!sec.ks || !isLocked()) return fail('Rien à déverrouiller.');
    const wait = attemptWait();
    if (wait) await sleep(wait);
    const h = handleOf(recoveryKey);
    const r = h ? await secretsCall('vUnwrap', { h, w: sec.ks.recovery, recovery: true }).catch(() => null) : null;
    if (!r || r.notRecovery) return fail('Ce n’est pas une clé de secours : 32 caractères, en 8 groupes de 4.');
    const dek = r.ok ? Buffer.from(bufOf(r.key)) : null;
    if (r.key) r.key.fill(0);
    if (!dek || vault.keyId(dek) !== sec.ks.keyId) {
      vault.wipe(dek);
      noteFailure();
      return fail('Clé de secours incorrecte.');
    }
    if (sec.ks.lock.enabled) {
      try {
        const err = await lockPasswordError(newPassword);
        if (err) throw new Error(err);
        sec.ks.password = await wrapLockPassword(newPassword, dek);
      } catch (e) {
        vault.wipe(dek);
        return fail(e.message);
      }
    }
    // Le trousseau n'avait pas rendu la clé (mise à jour de l'app…) : on l'y range de nouveau.
    if ((!sec.ks.lock.enabled || sec.ks.lock.touchId) && systemStore().ok) {
      try {
        sec.ks.system = systemWrap(dek);
      } catch (e) {
        diag('securite', 'trousseau', e && e.message);
      }
    }
    await saveKeystore(sec.ks);
    setDek(dek);
    diag('securite', 'déverrouillé (clé de secours)');
    if (sec.ks.migration) runMigration(sec.ks.migration.to);
    return { ok: true };
  },

  async unlockTouchId() {
    if (!sec.ks || !isLocked() || !sec.ks.lock.touchId || !sec.ks.system) return fail('Touch ID n’est pas activé.');
    try {
      if (!FAKE_TOUCH) {
        if (!touchIdAvailable()) return fail('Touch ID n’est pas disponible.');
        await systemPreferences.promptTouchID('déverrouiller Marginalia');
      }
    } catch {
      return fail('Touch ID n’a pas reconnu l’empreinte (ou a été annulé).');
    }
    try {
      setDek(systemUnwrap(sec.ks.system));
    } catch (e) {
      diag('securite', 'trousseau', e && e.message);
      return fail('Le trousseau n’a pas rendu la clé : utilisez votre mot de passe.');
    }
    diag('securite', 'déverrouillé (Touch ID)');
    if (sec.ks.migration) runMigration(sec.ks.migration.to);
    return { ok: true };
  },

  /** Nouvelle clé de données et clé de secours, montrées avant l'activation (rien n'est encore écrit). */
  async prepare() {
    if (sec.ks) throw new Error('Le chiffrement est déjà activé.');
    return newPending('enable', vault.newDek());
  },

  /** Active le chiffrement (et le verrouillage si `lock` est fourni), puis chiffre tous les fichiers. */
  async enable({ token, lock }) {
    if (sec.ks) throw new Error('Le chiffrement est déjà activé.');
    if (isLocked()) throw new vault.LockedError();
    const sys = systemStore();
    if (!lock && !sys.ok) throw new Error(sys.reason);
    if (lock) {
      const err = await lockPasswordError(lock.password);
      if (err) throw new Error(err);
    }
    const p = takePending(token, 'enable');
    const lk = lock ? lockOptions(lock) : { enabled: false, touchId: false, autoLockMinutes: 15, lockOnSleep: true };
    const now = new Date().toISOString();
    const ks = {
      format: 1,
      keyId: vault.keyId(p.dek),
      enabled: true,
      migration: { to: 'encrypted', startedAt: now },
      system: !lock || lk.touchId ? systemWrap(p.dek) : null,
      recovery: { ...vault.wrapWithRecovery(p.recoveryKey, p.dek), createdAt: now },
      password: lock ? await wrapLockPassword(lock.password, p.dek) : null,
      lock: lk,
      createdAt: now,
    };
    // Ce qui attend est écrit, puis une copie de la base est mise de côté avant la conversion.
    await flushAll();
    await inSaveChain(async () => {
      const cur = await readDbFile(dbPath());
      if (cur.ok) await writeBackup('avant-chiffrement-', cur.text, 3);
    });
    await saveKeystore(ks);
    sec.ks = ks;
    sec.dek = p.dek;
    sec.lastActivity = Date.now();
    diag('securite', 'chiffrement activé', { verrouillage: !!lock, touchId: lk.touchId });
    buildMenu();
    runMigration('encrypted');
    return { ok: true };
  },

  /** Données déjà chiffrées : ajoute le mot de passe (la clé de secours actuelle reste valable). */
  async enableLock(o) {
    requireUnlocked();
    if (!sec.ks || !sec.ks.enabled) throw new Error('Activez d’abord le chiffrement.');
    if (sec.ks.lock.enabled) throw new Error('Le verrouillage est déjà activé.');
    const err = await lockPasswordError(o.password);
    if (err) throw new Error(err);
    sec.ks.password = await wrapLockPassword(o.password, sec.dek);
    sec.ks.lock = lockOptions(o, sec.ks.lock);
    // Sans Touch ID, la copie du trousseau disparaît : le mot de passe devient indispensable.
    sec.ks.system = sec.ks.lock.touchId ? sec.ks.system || systemWrap(sec.dek) : null;
    await saveKeystore(sec.ks);
    sec.lastActivity = Date.now();
    diag('securite', 'verrouillage activé', { touchId: sec.ks.lock.touchId });
    buildMenu();
    return { ok: true };
  },

  async disableLock({ password }) {
    requireUnlocked();
    if (!sec.ks || !sec.ks.lock.enabled) return { ok: true };
    const sys = systemStore();
    if (!sys.ok) return fail(sys.reason + ' Désactivez plutôt le chiffrement.');
    if (!(await passwordOk(password))) return fail('Mot de passe incorrect.');
    sec.ks.system = systemWrap(sec.dek);
    sec.ks.password = null;
    sec.ks.lock = { ...sec.ks.lock, enabled: false, touchId: false };
    await saveKeystore(sec.ks);
    diag('securite', 'verrouillage désactivé');
    buildMenu();
    return { ok: true };
  },

  /** Déchiffre tout et retire le fichier de clés (quand tout est vérifié en clair). */
  async disable({ password }) {
    requireUnlocked();
    if (!sec.ks) return { ok: true };
    if (sec.ks.lock.enabled && !(await passwordOk(password))) return fail('Mot de passe incorrect.');
    await flushAll();
    await inSaveChain(async () => {
      const cur = await readDbFile(dbPath());
      if (cur.ok) await writeBackup('avant-dechiffrement-', cur.text, 3);
    });
    // Copie dans le trousseau si possible : une conversion interrompue reprend sans rien demander.
    if (!sec.ks.system && systemStore().ok) sec.ks.system = systemWrap(sec.dek);
    sec.ks.enabled = false;
    sec.ks.lock = { ...sec.ks.lock, enabled: false, touchId: false };
    sec.ks.migration = { to: 'plain', startedAt: new Date().toISOString() };
    await saveKeystore(sec.ks);
    diag('securite', 'chiffrement désactivé : déchiffrement des fichiers');
    buildMenu();
    runMigration('plain');
    return { ok: true };
  },

  async resume() {
    requireUnlocked();
    if (sec.ks && sec.ks.migration) runMigration(sec.ks.migration.to);
    return { ok: true };
  },

  async changePassword({ oldPassword, newPassword }) {
    requireUnlocked();
    if (!sec.ks || !sec.ks.password) throw new Error('Aucun mot de passe à changer.');
    const err = await lockPasswordError(newPassword);
    if (err) throw new Error(err);
    if (!(await passwordOk(oldPassword))) return fail('Mot de passe actuel incorrect.');
    sec.ks.password = await wrapLockPassword(newPassword, sec.dek);
    await saveKeystore(sec.ks);
    diag('securite', 'mot de passe changé');
    return { ok: true };
  },

  /** Nouvelle clé de secours (l'ancienne reste valable jusqu'à la confirmation). */
  async prepareRecovery({ password }) {
    requireUnlocked();
    if (!sec.ks) throw new Error('Le chiffrement n’est pas activé.');
    if (sec.ks.lock.enabled && !(await passwordOk(password))) return fail('Mot de passe incorrect.');
    return { ok: true, ...newPending('recovery', sec.dek) };
  },
  async commitRecovery({ token }) {
    requireUnlocked();
    const p = takePending(token, 'recovery');
    sec.ks.recovery = { ...vault.wrapWithRecovery(p.recoveryKey, sec.dek), createdAt: new Date().toISOString() };
    await saveKeystore(sec.ks);
    diag('securite', 'nouvelle clé de secours');
    return { ok: true };
  },
  async cancelPending() {
    if (sec.pending && sec.pending.dek && sec.pending.dek !== sec.dek) vault.wipe(sec.pending.dek);
    sec.pending = null;
    return { ok: true };
  },

  async setOptions(o) {
    requireUnlocked();
    if (!sec.ks || !sec.ks.lock.enabled) throw new Error('Le verrouillage n’est pas activé.');
    // Assouplir le verrouillage (délai plus long ou supprimé, plus de verrouillage à la veille, Touch ID)
    // se confirme dans une fenêtre du système : une page piégée ne peut pas le faire en silence.
    const cur = sec.ks.lock;
    const delay = o.autoLockMinutes !== undefined ? validDelay(o.autoLockMinutes, cur.autoLockMinutes) : cur.autoLockMinutes;
    const weaker =
      (o.autoLockMinutes !== undefined && cur.autoLockMinutes > 0 && (delay === 0 || delay > cur.autoLockMinutes)) ||
      (o.lockOnSleep !== undefined && !o.lockOnSleep && cur.lockOnSleep) ||
      (o.touchId !== undefined && !!o.touchId && !cur.touchId);
    if (weaker && !(E2E && process.env.MARGINALIA_E2E_SKIP_CONFIRM === '1')) {
      const r = await dialog.showMessageBox(parentWindow(), {
        type: 'warning',
        message: 'Assouplir le verrouillage de Marginalia ?',
        detail: 'Ce réglage rend le verrouillage moins strict. Confirmez seulement si vous venez de le changer vous-même.',
        buttons: ['Confirmer', 'Annuler'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (r.response !== 0) return fail('Changement annulé.');
    }
    if (o.autoLockMinutes !== undefined) sec.ks.lock.autoLockMinutes = delay;
    if (o.lockOnSleep !== undefined) sec.ks.lock.lockOnSleep = !!o.lockOnSleep;
    if (o.touchId !== undefined) {
      if (o.touchId) {
        if (!touchIdAvailable() || !systemStore().ok) return fail('Touch ID n’est pas disponible sur cet ordinateur.');
        sec.ks.system = systemWrap(sec.dek);
        sec.ks.lock.touchId = true;
      } else {
        sec.ks.system = null;
        sec.ks.lock.touchId = false;
      }
    }
    await saveKeystore(sec.ks);
    sec.lastActivity = Date.now();
    return { ok: true };
  },

  async lockNow() {
    return { ok: await lockNow('demande') };
  },

  /** Clé de secours en attente : impression (dialogue du système) ou PDF à enregistrer. */
  async printRecovery({ token, mode }) {
    const p = sec.pending;
    if (!p || p.token !== token) throw new Error('Cette clé de secours a expiré : recommencez.');
    const html = RECOVERY_HTML(p.recoveryKey);
    if (mode === 'print') {
      const win = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, contextIsolation: true } });
      try {
        await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
        const ok = await new Promise((resolve) => win.webContents.print({ silent: false, printBackground: true }, (success) => resolve(success)));
        return { ok };
      } finally {
        if (!win.isDestroyed()) win.destroy();
      }
    }
    const pdf = await renderRecoveryPdf(html);
    const r = await dialog.showSaveDialog(parentWindow(), {
      title: 'Enregistrer la clé de secours',
      defaultPath: path.join(app.getPath('documents'), 'Marginalia - clé de secours.pdf'),
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false };
    await writeAtomic(r.filePath, pdf);
    return { ok: true, path: r.filePath };
  },

  async answer({ id, value }) {
    const resolve = asks.get(id);
    if (resolve) {
      asks.delete(id);
      resolve(typeof value === 'string' ? value : null);
    }
    return { ok: true };
  },
};
handle('marginalia:security', async (_e, op, args) => {
  const fn = Object.prototype.hasOwnProperty.call(securityOps, op) ? securityOps[op] : null;
  if (!fn) throw new Error('Opération inconnue');
  const r = await secretsOp(() => fn(args && typeof args === 'object' ? args : {}));
  if (op !== 'status' && op !== 'answer') setImmediate(broadcastSecurity);
  return r;
});

// ── Espaces chiffrés (voir electron/spaces.cjs) ──────────────
// Le contenu d'un espace chiffré voyage dans la base sous forme de capsule scellée (sealedSpaces), avec
// les clés enveloppées (spaceKeys) et la liste des fichiers qui lui appartiennent (spaceOwners) :
// tout est écrit d'un seul tenant avec la base, donc sauvegardé et restauré avec elle. L'interface ne
// reçoit jamais ces trois champs ; elle confie, à chaque enregistrement, les capsules en clair des
// espaces déverrouillés qui ont changé au processus des secrets (ci-dessous), qui les scelle. Espace
// verrouillé : sa capsule est reconduite telle quelle.
//
// Ce processus-ci ne voit JAMAIS ni le mot de passe, ni la clé de secours, ni la clé maîtresse, ni le
// contenu en clair d'un espace (sauf Touch ID, voir spaceOps.unlock) : une chaîne JavaScript ne s'efface
// pas, et ce processus vit aussi longtemps que l'app. Tout cela ne vit que dans deux processus qui
// meurent au verrouillage : le rendu (remplacé par un processus neuf, voir freshRenderer) et le
// processus des secrets (electron/secrets-worker.cjs, terminé).
const sp = {
  ks: null, // clés enveloppées (mot de passe, clé de secours, Touch ID)
  skLoaded: false, // le processus des secrets tient la clé maîtresse (un espace au moins est déverrouillé, ou va l'être)
  unlocked: new Set(),
  blobs: new Map(), // id d'espace → capsule scellée (base64)
  hashes: new Map(), // id d'espace → empreinte de la dernière capsule scellée (évite de resceller)
  owners: new Map(), // id de fichier (livre, écrit) → id d'espace
  ids: new Map(), // id d'espace → éléments de sa capsule (« collection:id »), pour repérer ce qui y entre
  pending: new Set(), // éléments dont les fichiers ne sont peut-être pas encore à leur place (écrit dans la base : reprise après coupure ; voir reconcileItem)
  fresh: new Set(), // éléments nouveaux scellés dès leur première écriture (storeFile { space }), pas encore cités par une capsule
  gens: new Map(), // id d'espace ouvert → génération de sa dernière capsule (voir le repère, spaces-anchor.json)
  v2: new Set(), // espaces ouverts dont la capsule porte FILES_V2 (drapeau gardé tel quel ; plus aucun effet sur la lecture)
  cites: new Map(), // id d'espace ouvert → fichiers (livres, écrits, corbeille) cités par sa capsule authentifiée
  released: new Map(), // id d'espace ouvert → { id: [[fichier, empreinte du chiffré], …] } : sorties notées DANS sa capsule authentifiée (seule autorisation de rendre un fichier lisible, voir exitFile)
  releasedDirty: new Set(), // espaces ouverts dont les sorties notées ont changé : capsule rescellée avant la prochaine écriture de la base
  leaving: new Map(), // id → espace qu'il a quitté pendant cette session (mémoire seulement) : ses fichiers pas encore notés peuvent l'être, cet espace ouvert
  keysLost: false, // des capsules sans clés (base modifiée, ou restauration partielle) : aucun nouveau mot de passe
  base: null, // dernière base reçue de l'interface (sans les champs ci-dessus)
  meta: { version: null, items: null },
  failures: 0,
  nextTryAt: 0,
  carryOver: false, // rendu remplacé après le verrouillage d'UN espace : les autres restent ouverts
  unlockedAt: 0, // dernier déverrouillage (point de départ du verrouillage après inactivité)
};
class SpaceLockedError extends Error {
  constructor(message) {
    super(message || 'Cet espace est verrouillé : déverrouillez-le pour accéder à son contenu.');
    this.code = 'MG_SPACE_LOCKED';
  }
}

// ── Presse-papiers ───────────────────────────────────────────
// Ce qui a été copié pendant qu'un espace chiffré était ouvert, et la clé de secours copiée depuis les
// fenêtres qui l'affichent, ne survivent pas au verrouillage ni à la fermeture (la clé de secours, pas
// plus d'une minute non plus). Le rendu signale seulement qu'il a copié (jamais le contenu) ; on garde
// ici l'empreinte de ce que contient alors le presse-papiers, et on ne le vide que s'il la contient
// encore : ce que l'utilisateur a copié ailleurs depuis n'est jamais effacé.
const CLIP_SECRET_MS = E2E && Number(process.env.MARGINALIA_E2E_CLIP_SECRET_MS) > 0 ? Number(process.env.MARGINALIA_E2E_CLIP_SECRET_MS) : 60000;
const clip = { hash: null, kind: null, timer: null, seq: 0, pending: null };
/** Empreinte de tout ce que contient le presse-papiers (chaque format) ; null s'il est vide ou illisible. */
async function clipboardHash() {
  try {
    const h = crypto.createHash('sha256');
    let n = 0;
    for (const item of await clipboard.read()) {
      for (const type of [...item.types].sort()) {
        const v = await item.getType(type).catch(() => null);
        h.update(type + '\0');
        if (v && typeof v.arrayBuffer === 'function') h.update(Buffer.from(await v.arrayBuffer()));
        else if (v) h.update(JSON.stringify(v));
        h.update('\0');
        n++;
      }
    }
    return n ? h.digest('hex') : null;
  } catch {
    return null;
  }
}
/** Le rendu vient de copier : contenu d'un espace ouvert (`space`) ou clé de secours (`secret`). */
function clipboardMark(kind) {
  if (kind !== 'space' && kind !== 'secret') return;
  if (kind === 'space' && !sp.unlocked.size) return; // aucun espace ouvert : copie ordinaire
  const seq = ++clip.seq;
  // Signalé juste après l'écriture ; un presse-papiers encore vide est relu un peu plus tard.
  const take = async (tries) => {
    const h = await clipboardHash();
    if (seq !== clip.seq) return;
    if (!h && tries > 0) {
      await sleep(150);
      return take(tries - 1);
    }
    if (clip.timer) clearTimeout(clip.timer);
    clip.timer = null;
    clip.hash = h;
    clip.kind = h ? kind : null;
    if (h && kind === 'secret') clip.timer = setTimeout(() => clipboardWipe('secret'), CLIP_SECRET_MS);
  };
  // Relevé en cours : un effacement demandé entre-temps (copie puis verrouillage aussitôt) l'attend.
  const p = take(3).catch(() => {});
  clip.pending = p;
  p.then(() => {
    if (clip.pending === p) clip.pending = null;
  });
}
/**
 * Vide le presse-papiers s'il contient encore ce que l'app y a mis (`kind` : seulement ce genre-là).
 * Les effacements se suivent : `clipWiping` est le dernier (attendu avant de quitter).
 */
let clipWiping = Promise.resolve(false);
function clipboardWipe(kind) {
  clipWiping = clipWiping
    .then(async () => {
      // Empreinte en cours de relevé (copie faite juste avant) : attendue, pas abandonnée.
      if (clip.pending) await clip.pending;
      if (kind && clip.kind !== kind) return false;
      clip.seq++; // un relevé commencé après cette demande est abandonné
      if (clip.timer) clearTimeout(clip.timer);
      const h = clip.hash;
      Object.assign(clip, { hash: null, kind: null, timer: null });
      return h ? clipboardWipeNow(h) : false;
    })
    .catch(() => false);
  return clipWiping;
}
/**
 * Linux : la sélection primaire (texte surligné, collé au clic du milieu) garde ce qui a été sélectionné
 * dans un espace ouvert ; vidée au verrouillage et à la fermeture si un espace était ouvert. Elle n'a pas
 * d'empreinte relevée : elle est vidée quoi qu'elle contienne.
 */
function selectionWipe() {
  if (process.platform !== 'linux') return;
  try {
    if (clipboard.selection) clipboard.selection.clear();
  } catch {
    /* sélection indisponible (pas de serveur graphique) */
  }
}
async function clipboardWipeNow(h) {
  if ((await clipboardHash()) !== h) return false;
  try {
    clipboard.clear();
  } catch {
    return false;
  }
  diag('espaces', 'presse-papiers vidé');
  return true;
}
handle('marginalia:clipboard', async (_e, op, kind) => {
  if (op === 'mark') clipboardMark(kind);
  else if (op === 'wipe') await clipboardWipe(kind === 'secret' ? 'secret' : undefined);
});

// ── Processus des secrets (electron/secrets-worker.cjs) ──────
// Lancé à la demande (une saisie de mot de passe, un espace qu'on ouvre), terminé dès qu'il ne sert plus
// et, toujours, au verrouillage : ce qu'il a vu meurt avec lui. Le rendu lui parle par un MessagePort
// direct (ce processus-ci ne fait que relier les deux bouts) ; ce processus-ci lui parle par parentPort
// et ne reçoit de lui que du chiffré, des empreintes et des identifiants.
const secrets = { cur: null, gen: 0, busy: 0, idleTimer: null };
const SECRETS_IDLE_MS = 30000;
function secretsStart() {
  if (secrets.cur) return secrets.cur;
  const proc = utilityProcess.fork(path.join(__dirname, 'secrets-worker.cjs'), [], { serviceName: 'Marginalia secrets', stdio: 'inherit' });
  const w = { proc, gen: ++secrets.gen, seq: 0, calls: new Map(), reveals: 0, deposits: 0, alive: true, expected: false };
  proc.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    if (typeof m.reveals === 'number') w.reveals = m.reveals;
    if (typeof m.deposits === 'number') w.deposits = m.deposits;
    if (m.evt === 'deposits') return secretsIdleSoon();
    if (m.evt === 'reveals') return void setImmediate(secretsIdleCheck); // tout retiré : plus rien à garder
    const c = w.calls.get(m.id);
    if (!c) return;
    w.calls.delete(m.id);
    if (m.ok) c.resolve(m.r);
    else {
      const e = new Error(String(m.error || 'Erreur du processus des secrets'));
      if (m.code) e.code = m.code;
      c.reject(e);
    }
  });
  proc.on('exit', (code) => {
    w.alive = false;
    for (const c of w.calls.values()) c.reject(new Error('Le processus des secrets s’est arrêté.'));
    w.calls.clear();
    if (secrets.cur !== w) return;
    secrets.cur = null;
    if (!w.expected) {
      diag('espaces', 'processus des secrets arrêté', { code });
      // La clé maîtresse est perdue : les espaces ouverts ne peuvent plus être enregistrés. On les
      // verrouille, et le rendu (qui tient leur contenu) repart de zéro.
      if (sp.skLoaded || sp.unlocked.size) {
        sp.unlocked.clear();
        sp.skLoaded = false;
        notify('Les espaces chiffrés ont été verrouillés après un incident. Leur contenu enregistré est intact.', 'info');
        if (mainWindow && !mainWindow.isDestroyed()) freshRenderer(mainWindow, 'secrets-perdus').catch((e) => diag('fenetre', 'remplacement du rendu', e && e.message));
      }
    }
  });
  secrets.cur = w;
  secretsIdleSoon();
  return w;
}
function secretsCallOn(w, op, args, ports) {
  if (!w || !w.alive) return Promise.reject(new Error('Le processus des secrets est arrêté : recommencez.'));
  const id = ++w.seq;
  return new Promise((resolve, reject) => {
    w.calls.set(id, { resolve, reject });
    try {
      w.proc.postMessage({ id, op, args }, ports || []);
    } catch (e) {
      w.calls.delete(id);
      reject(e);
    }
  });
}
/** Opération dans le processus des secrets ; `spawn` : le lancer s'il ne tourne pas (Touch ID seulement). */
function secretsCall(op, args, { spawn = false } = {}) {
  const w = secrets.cur || (spawn ? secretsStart() : null);
  if (!w) return Promise.reject(Object.assign(new Error('Saisie expirée : recommencez.'), { code: 'MG_EXPIRED' }));
  return secretsCallOn(w, op, args);
}
/** Termine le processus des secrets : tout ce qu'il tenait (clé, secrets, contenus) disparaît avec lui. */
function secretsStop() {
  const w = secrets.cur;
  secrets.cur = null;
  if (secrets.idleTimer) clearTimeout(secrets.idleTimer);
  secrets.idleTimer = null;
  if (!w) return;
  w.expected = true;
  try {
    w.proc.kill();
  } catch {
    /* déjà parti */
  }
}
/** Rien à garder (aucune clé, aucune opération en cours, aucune saisie en attente, rien à retirer) : terminé tout de suite. */
function secretsIdleCheck() {
  const w = secrets.cur;
  const idle = () => secrets.cur === w && !sp.skLoaded && !secrets.busy && !w.calls.size && !w.reveals && !w.deposits;
  if (!w || !idle()) return;
  // Dernière question au processus lui-même (une saisie a pu arriver à l'instant).
  secretsCallOn(w, 'counts', {}).then(
    (c) => {
      w.deposits = c.deposits;
      w.reveals = c.reveals;
      if (idle()) secretsStop();
    },
    () => {},
  );
}
function secretsIdleSoon() {
  // Garde-fou : sans clé à garder, le processus ne survit pas plus de 30 s (saisie déposée puis abandonnée).
  if (secrets.idleTimer) clearTimeout(secrets.idleTimer);
  secrets.idleTimer = setTimeout(() => {
    secrets.idleTimer = null;
    const w = secrets.cur;
    if (w && !sp.skLoaded && !secrets.busy && !w.calls.size) secretsStop();
  }, SECRETS_IDLE_MS);
  secrets.idleTimer.unref?.();
}
/** Une opération qui enchaîne plusieurs appels : le processus n'est pas terminé au milieu. */
async function secretsOp(fn) {
  secrets.busy++;
  try {
    return await fn();
  } finally {
    secrets.busy--;
    if (!secrets.busy) setImmediate(secretsIdleCheck);
  }
}
/**
 * Un espace se verrouille, d'autres restent ouverts : le processus des secrets, qui a vu le contenu de
 * celui-ci, est remplacé par un neuf. La clé maîtresse passe directement de l'un à l'autre (MessagePort
 * entre les deux ; ce processus-ci ne la voit pas).
 */
async function secretsRespawn() {
  const old = secrets.cur;
  if (!old) return false;
  secrets.cur = null;
  old.expected = true;
  const fresh = secretsStart();
  const { port1, port2 } = new MessageChannelMain();
  try {
    const [, got] = await Promise.all([secretsCallOn(old, 'handoffOut', {}, [port1]), secretsCallOn(fresh, 'handoffIn', {}, [port2])]);
    return !!got;
  } catch (e) {
    diag('espaces', 'passage de la clé', e && e.message);
    return false;
  } finally {
    try {
      old.proc.kill();
    } catch {
      /* déjà parti */
    }
  }
}
/** Poignée déposée par le rendu (voir preload.cjs) ; null si ce n'en est pas une. */
const handleOf = (v) => (v && typeof v === 'object' && typeof v.h === 'string' && v.h.length <= 64 ? v.h : null);
/** Ce que le rendu retirera lui-même du processus des secrets. */
const revealRef = (rh) => ({ h: rh, gen: secrets.cur ? secrets.cur.gen : 0 });
// Le rendu demande un canal direct vers le processus des secrets (lancé si besoin) ; `known` : la
// génération du canal qu'il a déjà. Ce processus-ci ne voit passer aucun message de ce canal.
handle('marginalia:secrets-port', (event, known) => {
  const w = secrets.cur || secretsStart();
  if (known !== w.gen) {
    const { port1, port2 } = new MessageChannelMain();
    w.proc.postMessage({ op: 'port' }, [port1]);
    event.sender.postMessage('marginalia:secrets-port', w.gen, [port2]);
  }
  secretsIdleSoon();
  return w.gen;
});

function lockAllSpaces() {
  if (sp.unlocked.size) selectionWipe();
  sp.unlocked.clear();
  sp.skLoaded = false;
  secretsStop();
  clipboardWipe();
}
/**
 * Plus aucun espace ouvert, hors verrouillage (dernier espace dont on retire le chiffrement, échec
 * d'ouverture) : la clé maîtresse est oubliée. Si une saisie attend dans le processus des secrets (un
 * déverrouillage en route), il n'est pas terminé tout de suite : il efface la clé et finira inactif.
 */
function releaseSk() {
  sp.unlocked.clear();
  sp.skLoaded = false;
  const w = secrets.cur;
  if (!w) return;
  if (secrets.busy || w.calls.size || w.deposits || w.reveals) {
    secretsCallOn(w, 'forget', {}).catch(() => {});
    secretsIdleSoon();
  } else secretsStop();
}
/**
 * Base lue sur le disque : les champs des espaces restent ici, l'interface reçoit le reste.
 * `sp.carryOver` : rendu neuf après le verrouillage d'un seul espace ; les autres restent ouverts (l'état
 * en mémoire est celui du disque, toutes les écritures ayant été attendues), le rendu les rouvrira.
 */
function absorbSpaces(data) {
  if (sp.carryOver) {
    sp.carryOver = false;
    if (data && typeof data === 'object') {
      for (const k of ['sealedSpaces', 'spaceOwners', 'spacePending', 'spaceRelease', 'spaceKeys']) delete data[k];
      sp.base = JSON.stringify(data);
      sp.meta = { version: data.version ?? null, items: countItems(data) };
      return data;
    }
  }
  lockAllSpaces(); // nouvelle page : elle ne contient aucun espace déverrouillé
  sp.blobs.clear();
  sp.hashes.clear();
  sp.owners.clear();
  sp.ids.clear();
  sp.pending.clear();
  sp.fresh.clear();
  sp.cites.clear();
  sp.released.clear();
  sp.releasedDirty.clear();
  sp.leaving.clear();
  sp.gens.clear();
  sp.v2.clear();
  sp.keysLost = false;
  sp.ks = null;
  sp.base = null;
  if (!data || typeof data !== 'object') return data;
  const sealed = data.sealedSpaces;
  if (sealed && typeof sealed === 'object' && !Array.isArray(sealed)) {
    for (const [id, b64] of Object.entries(sealed)) if (spacesKit.isSpaceId(id) && typeof b64 === 'string') sp.blobs.set(id, b64);
  }
  const owners = data.spaceOwners;
  if (owners && typeof owners === 'object' && !Array.isArray(owners)) {
    for (const [id, ws] of Object.entries(owners)) if (spacesKit.isSpaceId(id) && spacesKit.isSpaceId(ws)) sp.owners.set(id, ws);
  }
  // Éléments notés (fichiers peut-être pas encore à leur place) : avec ou sans espace (un élément qui
  // redevient commun reste noté jusqu'à ce que ses fichiers soient rendus lisibles).
  // La liste n'autorise rien : elle dit seulement où regarder (voir exitFile). « spaceRelease »
  // (tickets de sortie d'une version précédente de cette branche) n'est plus lu, et disparaît ci-dessous.
  if (Array.isArray(data.spacePending)) for (const id of data.spacePending) if (spacesKit.isSpaceId(id)) sp.pending.add(id);
  if (spacesKit.validKeystore(data.spaceKeys)) sp.ks = data.spaceKeys;
  // Des espaces scellés mais pas (ou plus) de clés valables : surtout ne pas en créer de nouvelles
  // par-dessus, ce contenu deviendrait définitivement illisible.
  sp.keysLost = !sp.ks && (sp.blobs.size > 0 || sp.owners.size > 0);
  if (sp.keysLost) diag('espaces', 'capsules sans clés');
  delete data.sealedSpaces;
  delete data.spaceOwners;
  delete data.spacePending;
  delete data.spaceRelease;
  delete data.spaceKeys;
  sp.base = JSON.stringify(data);
  sp.meta = { version: data.version ?? null, items: countItems(data) };
  return data;
}
/** Base de l'interface + champs des espaces = texte écrit sur le disque. */
function composeDb(json) {
  if (!sp.ks && !sp.blobs.size) return json;
  const t = json.trimEnd();
  if (t[t.length - 1] !== '}') throw new Error('Base invalide');
  const extra =
    '"sealedSpaces":' +
    JSON.stringify(Object.fromEntries(sp.blobs)) +
    ',"spaceOwners":' +
    JSON.stringify(Object.fromEntries(sp.owners)) +
    (sp.pending.size ? ',"spacePending":' + JSON.stringify([...sp.pending]) : '') +
    (sp.ks ? ',"spaceKeys":' + JSON.stringify(sp.ks) : '');
  return t.slice(0, -1) + (/^\{\s*$/.test(t.slice(0, -1)) ? '' : ',') + extra + '}';
}
const CAPSULE_LISTS = spacesKit.CAPSULE_LISTS;
/**
 * Ce qui vient d'entrer dans un espace chiffré était peut-être en clair dans les copies de secours de la
 * base (db.json.bak, sauvegardes quotidiennes, copies d'avant migration) : on l'en retire, sinon le
 * chiffrement de l'espace ne protégerait rien. Le reste de chaque copie est conservé, sa date aussi.
 */
async function scrubBackups(entered, enteredFiles = new Set()) {
  if (entered.size) {
    const byCol = new Map();
    for (const key of entered) {
      const at = key.indexOf(':');
      const col = key.slice(0, at);
      if (!byCol.has(col)) byCol.set(col, new Set());
      byCol.get(col).add(key.slice(at + 1));
    }
    await rewriteBackups((data) => {
      let changed = false;
      for (const [col, ids] of byCol) {
        if (col === 'maps') {
          if (data.maps && typeof data.maps === 'object') for (const k of ids) if (Object.prototype.hasOwnProperty.call(data.maps, k)) { delete data.maps[k]; changed = true; }
        } else if (Array.isArray(data[col])) {
          const kept = data[col].filter((x) => !(x && ids.has(x.id)));
          if (kept.length !== data[col].length) { data[col] = kept; changed = true; }
        }
      }
      return changed;
    }, 'nettoyage d’une copie de secours');
  }
  if (enteredFiles.size) await sealAsideFiles(enteredFiles);
}
/**
 * Copies de la base gardées par l'app : db.json.bak, sauvegardes de backups/ (quotidiennes, avant
 * migration, avant chiffrement…), et la base mise de côté avant une restauration (avant-restauration-*).
 */
async function backupDbFiles() {
  const files = [dbPath() + '.bak'];
  for (const n of await fsp.readdir(backupsDir()).catch(() => [])) {
    if (n.endsWith('.tmp')) continue;
    if (n.endsWith('.json')) files.push(path.join(backupsDir(), n));
    else if (n.startsWith('avant-restauration-')) for (const x of ['db.json', 'db.json.bak']) files.push(path.join(backupsDir(), n, x));
  }
  return files;
}
/** Réécrit chaque copie que `edit(data)` modifie (rend true) ; le reste de la copie est conservé, sa date aussi. */
async function rewriteBackups(edit, what) {
  for (const f of await backupDbFiles()) {
    try {
      const st = await fsp.lstat(f).catch(() => null);
      if (!st || !st.isFile()) continue;
      const r = await readDbFile(f);
      if (!r.ok || !edit(r.data)) continue;
      await writeData(f, JSON.stringify(r.data));
      await fsp.utimes(f, st.atime, st.mtime).catch(() => {});
    } catch (e) {
      diag('espaces', what, path.basename(f), e && e.message);
    }
  }
}
/**
 * Fichiers qui viennent d'entrer dans un espace chiffré : leur copie dans la bibliothèque mise de côté
 * avant une restauration (backups/avant-restauration-*\/library/<id>) est scellée elle aussi, avec la
 * clé de l'espace (jamais supprimée : elle reste lisible, l'espace ouvert).
 */
async function sealAsideFiles(ids) {
  for (const n of await fsp.readdir(backupsDir()).catch(() => [])) {
    if (!n.startsWith('avant-restauration-')) continue;
    for (const id of ids) {
      const ws = sp.owners.get(id);
      if (!ws || !spaceReady(ws) || !spacesKit.isSpaceId(id)) continue;
      const dir = path.join(backupsDir(), n, 'library', id);
      const st = await fsp.lstat(dir).catch(() => null);
      if (!st || !st.isDirectory()) continue;
      for (const f of await zipkit.listFiles(dir).catch(() => [])) {
        if (f.rel.endsWith('.tmp')) continue;
        try {
          const buf = await fsp.readFile(f.full);
          if (spacesKit.isSealed(buf)) continue;
          const plain = vault.isSealed(buf) ? decodeIn(buf) : buf;
          try {
            const copy = exactBytes(plain);
            await writeAtomic(f.full, await secretsCallWiping('spSealFile', { wsId: ws, buf: copy, ctx: fileCtx(id, f.rel) }, copy));
          } finally {
            plain.fill(0);
            buf.fill(0);
          }
        } catch (e) {
          diag('espaces', 'scellement d’une copie mise de côté', n, e && e.message);
        }
      }
    }
  }
}
/**
 * Mot de passe, clé de secours ou Touch ID changés : les copies de la base gardées par l'app reçoivent
 * les nouvelles enveloppes de la clé maîtresse (la même clé : elles restent restaurables). Sinon une
 * ancienne copie et l'ancien mot de passe (ou l'ancienne clé de secours) rendraient encore la clé.
 * Une copie dont les clés sont d'une autre clé maîtresse n'est pas touchée.
 */
async function refreshBackupKeys() {
  const ks = sp.ks;
  if (!ks) return;
  const now = JSON.stringify(ks);
  await rewriteBackups((data) => {
    const old = data.spaceKeys;
    if (!spacesKit.validKeystore(old) || old.keyId !== ks.keyId || JSON.stringify(old) === now) return false;
    data.spaceKeys = ks;
    return true;
  }, 'clés d’une copie de secours');
}
const ownedBy = (wsId) => [...sp.owners].filter(([, ws]) => ws === wsId).map(([id]) => id);

// ── Repère des générations de capsules (spaces-anchor.json) ──
// Chaque capsule porte une génération authentifiée, qui croît à chaque scellement. Le repère garde, HORS
// de la base, la dernière génération écrite de chaque espace, avec un HMAC de la clé maîtresse (calculé
// par le processus des secrets) : une capsule plus ancienne remise dans db.json (copie de la base,
// sauvegarde, synchronisation) se voit au déverrouillage. Ordre : la base d'abord, le repère ensuite ;
// une coupure entre les deux laisse un repère en retard (sans effet), jamais en avance.
// Limites : remettre aussi un ancien repère, ou le supprimer, n'est pas détecté (rien sur le disque ne
// résiste à un retour en arrière de tout le dossier) ; une restauration le met de côté.
const anchorFile = () => path.join(userData(), 'spaces-anchor.json');
async function readAnchor() {
  const out = new Map();
  let j;
  try {
    j = JSON.parse(await fsp.readFile(anchorFile(), 'utf8'));
  } catch {
    return out; // absent (jamais écrit, ou mis de côté par une restauration) ou illisible
  }
  const gens = j && j.v === 1 && j.gens && typeof j.gens === 'object' && !Array.isArray(j.gens) ? j.gens : {};
  for (const [ws, e] of Object.entries(gens)) {
    if (spacesKit.isSpaceId(ws) && e && spacesKit.isGen(e.n) && typeof e.mac === 'string' && /^[0-9a-f]{64}$/.test(e.mac)) out.set(ws, { n: e.n, mac: e.mac });
  }
  return out;
}
const macEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
let anchorChain = Promise.resolve();
/** Repère mis à jour pour les espaces `set` (génération de sp.gens) ; `remove` : espaces qui ne sont plus chiffrés. */
function updateAnchor(set, remove = []) {
  const run = anchorChain
    .catch(() => {})
    .then(async () => {
      const gens = await readAnchor();
      const ids = set.filter((ws) => sp.gens.has(ws));
      if (ids.length) {
        const macs = await secretsCall('spGenMac', { pairs: ids.map((ws) => [ws, sp.gens.get(ws)]) });
        ids.forEach((ws, i) => macs[i] && gens.set(ws, { n: sp.gens.get(ws), mac: macs[i] }));
      }
      for (const ws of remove) gens.delete(ws);
      await writeAtomic(anchorFile(), Buffer.from(JSON.stringify({ v: 1, gens: Object.fromEntries(gens) }), 'utf8'));
    });
  anchorChain = run.catch((e) => diag('espaces', 'repère des générations', e && e.message));
  return anchorChain;
}
/** Livres et écrits de la base commune (dernière base reçue de l'interface, ou lue sur le disque). */
function mainFileIds() {
  const out = new Set();
  let db;
  try {
    db = sp.base == null ? null : JSON.parse(sp.base);
  } catch {
    return out;
  }
  for (const k of ['books', 'drafts']) for (const x of db && Array.isArray(db[k]) ? db[k] : []) if (x && typeof x.id === 'string') out.add(x.id);
  return out;
}
async function filesOf(id) {
  return (await zipkit.listFiles(path.join(libraryRoot(), id)).catch(() => [])).filter((f) => !f.rel.endsWith('.tmp'));
}
const fileCtx = (id, rel) => `${id}/${String(rel).split(/[\\/]+/).filter(Boolean).join('/')}`;
/** Octets rendus par le processus des secrets (Uint8Array) vus comme un Buffer, sans copie. */
const bufOf = (u) => (Buffer.isBuffer(u) ? u : Buffer.from(u.buffer, u.byteOffset, u.byteLength));
/**
 * Octets à envoyer à un autre processus : copie exacte, dans un ArrayBuffer à elle. Un message copie
 * tout l'ArrayBuffer sous un Buffer ; or les petits Buffer de Node partagent une réserve de 8 Ko (où peut
 * se trouver, par exemple, la clé de données) : envoyer le Buffer lui-même enverrait toute la réserve.
 */
function exactBytes(b) {
  const u = new Uint8Array(b.byteLength);
  u.set(b);
  return u;
}
/** Appel avec des octets sensibles (`bytes`, copie exacte) : la copie est effacée dès le message parti. */
function secretsCallWiping(op, args, bytes, opts) {
  const p = secretsCall(op, args, opts);
  bytes.fill(0); // le message est déjà sérialisé (postMessage est synchrone)
  return p;
}
// ── Fichiers des éléments des espaces : chacun suit son élément ──
// Un seul mécanisme déplace des fichiers : reconcileItem. Chaque élément (livre, écrit) a une place
// voulue, sp.owners (un espace, ou rien : commun), décidée d'après les capsules authentifiées (à chaque
// enregistrement, à l'ouverture d'un espace) ; chaque fichier a une place réelle, lue dans son en-tête
// (en clair, ou scellé avec la marque d'un espace). Quand elles diffèrent, l'élément est noté dans
// sp.pending (écrit dans la base : repris après un arrêt ou une panne, à chaque enregistrement et à
// chaque déverrouillage) et ses fichiers sont remis à leur place un par un, chacun par la suite vérifiée
// de replaceVerified (copie écrite à côté, fsync, relue, comparée, renommée, dossier synchronisé) :
//   • en clair → scellé pour l'espace (seulement si l'élément est noté : un fichier en clair inattendu
//     n'a pas été écrit par Marginalia ; il n'est ni lu ni scellé, voir decodeFile) ;
//   • scellé → autre espace, ou scellé → en clair : seulement par exitFile, c'est-à-dire par LA règle de
//     sortie, appliquée par le processus des secrets avec les capsules authentifiées de TOUS les espaces
//     chiffrés, verrouillés compris (voir exitRule dans secrets-worker.cjs) :
//       – vers un autre espace T : la capsule de T cite l'élément, celle de l'espace d'origine ne le cite
//         plus (ou la personne retire son chiffrement), aucune des deux n'est suspecte (repère) ;
//       – en clair : aucune capsule ne cite l'élément, l'espace d'origine est ouvert, sa capsule n'est pas
//         suspecte et note la sortie de CE fichier (chemin et empreinte du chiffré) — ou la personne retire
//         son chiffrement ;
//       – MGLSPC1 (rien ne le lie à sa place) : seulement si la capsule de son espace cite l'élément, ou
//         s'il vient d'en sortir dans cette session ; jamais rendu en clair sans retrait du chiffrement.
//     « Cite » : la capsule contient l'élément, OU l'espace le range (un élément rangé dans deux espaces
//     chiffrés n'est contenu que par une capsule) sans l'avoir partagé. Partager dans un espace ordinaire
//     un élément d'un espace chiffré est une décision de sortie : elle n'existe que dans la capsule
//     (liste « shared », écrite par l'interface quand la personne range l'élément ailleurs, l'espace
//     ouvert) ; la base commune n'en décide jamais (voir citesId, exitRule). Une capsule écrite avant
//     cette liste cite tout ce que l'espace range, jusqu'à son prochain enregistrement ouvert.
//     Retrait du chiffrement de P : refusé si un élément de P est cité par la capsule d'un autre espace
//     chiffré (voir dropSpaceFiles) ; la personne le retire d'abord de l'un des deux.
//     L'interface fait de même pour le contenu de la capsule (voir SpaceGuard, src/lib/spaces.ts) : ce
//     qu'une capsule contenait ne devient pas commun parce que la base commune, à l'ouverture, le disait
//     rangé ou utilisé dans un espace ordinaire ; seul un geste de la session le fait sortir.
//     Rien de ce qui est en clair sur le disque (base, listes des propriétaires et des éléments notés,
//     corbeille, quarantaine.json) ne peut faire écrire en clair un contenu scellé, ni le faire passer à un
//     autre espace : au pire, ces listes font tenter un scellement, une reprise, ou un message.
// Fichier que la règle retient : il reste scellé, lisible avec son espace, et la personne sait pourquoi.
// Résidus acceptés : remettre en place TOUT le dossier des données (base, repère, bibliothèque) tel qu'il
// était à une date passée n'est pas détectable, ni remettre ensemble la base ET le repère (toutes les
// capsules d'une date passée) en gardant la bibliothèque d'aujourd'hui ; une remise en place partielle
// l'est (voir le repère). Un ancien fichier MGLSPC1 d'un élément d'un espace, posé par quelqu'un qui a
// accès au disque dans le dossier d'un AUTRE élément du même espace, s'y ouvre (rien ne le lie à sa
// place) : il est converti pour cet élément, et sortirait avec lui si la personne le retire de l'espace.
// Capsule écrite avant la liste « shared » : à son premier déverrouillage, les éléments que l'espace range
// SANS les contenir et que la base commune dit rangés dans un espace ordinaire sont notés partagés (ils
// étaient déjà communs, en clair) et la personne le voit ; une base modifiée avant ce déverrouillage peut
// donc faire noter partagé un élément déjà commun, jamais un élément qu'une capsule contient.
// La place voulue change AVANT les fichiers (la base est écrite d'abord) : une panne au milieu laisse les
// fichiers d'un élément à deux places, tous lisibles, car un fichier se lit d'après son en-tête (voir
// decodeFile), jamais d'après la seule liste des propriétaires. Un fichier qui ne s'ouvre pas est signalé
// comme endommagé.
const EMPTY = new Set();
const isV2 = (b) => spacesKit.isSealed(b) && !spacesKit.isLegacyFile(b);
const markCache = new Map(); // « clé maîtresse/espace » → marque publique (en-tête des fichiers)
async function markOfSpace(wsId) {
  const key = `${(sp.ks && sp.ks.keyId) || ''}/${wsId}`;
  let m = markCache.get(key);
  if (!m) {
    m = Buffer.from(bufOf(await secretsCall('spMarkOf', { wsId })));
    markCache.set(key, m);
  }
  return m;
}
let wsIdsCache = { base: null, ids: [] };
/** Espaces de la base commune (chiffrés ou non). */
function baseWorkspaceIds() {
  if (wsIdsCache.base !== sp.base) {
    let ids = [];
    try {
      const ws = sp.base == null ? [] : JSON.parse(sp.base).workspaces;
      ids = Array.isArray(ws) ? ws.map((w) => w && w.id).filter(spacesKit.isSpaceId) : [];
    } catch {
      ids = [];
    }
    wsIdsCache = { base: sp.base, ids };
  }
  return wsIdsCache.ids;
}
/** Espace (ou QUARANTINE) dont un fichier scellé porte la marque ; null : aucun connu. */
function sealOf(buf) {
  const wsIds = [...new Set([...sp.blobs.keys(), ...sp.unlocked, ...sp.owners.values(), ...baseWorkspaceIds()]), QUARANTINE];
  return secretsCall('spOwnerOf', { head: exactBytes(buf.subarray(0, 64)), wsIds });
}
function spaceName(wsId) {
  try {
    const w = (JSON.parse(sp.base).workspaces || []).find((x) => x && x.id === wsId);
    return w && typeof w.name === 'string' ? w.name.slice(0, 80) : null;
  } catch {
    return null;
  }
}
/** Fichier chiffré avec la clé de `wsId`, verrouillé : le message dit quel espace ouvrir. */
function lockedFor(wsId) {
  const name = wsId && spaceName(wsId);
  return new SpaceLockedError(name ? `Ce fichier est chiffré avec la clé de l’espace « ${name} », verrouillé : déverrouillez cet espace pour y accéder.` : undefined);
}
const itemError = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
// Refus voulu (le message à la personne est déjà affiché) : le rendu reconnaît REFUSED dans le message de
// l'erreur (seul le texte traverse l'IPC) et n'y ajoute pas « Enregistrement impossible… ».
const REFUSED = 'MG_REFUSED';
const refusal = (code, extra = {}) => itemError(code, `${REFUSED} : retrait du chiffrement refusé, rien n’a changé`, extra);
const relKey = (rel) => String(rel).split(/[\\/]+/).filter(Boolean).join('/');
// ── Sortie d'un fichier scellé : une seule règle, appliquée par le processus des secrets ──
// Un fichier scellé ne quitte son espace (en clair, ou rescellé pour un autre espace) que par exitFile, qui
// demande au processus des secrets d'appliquer LA règle (voir exitRule dans secrets-worker.cjs) avec les
// capsules de TOUS les espaces chiffrés (verrouillés compris : la clé maîtresse les ouvre, rien de leur
// contenu n'en sort) et le repère des générations. Ce processus-ci ne peut pas obtenir autrement le
// contenu en clair d'un fichier scellé à écrire, ni son chiffré pour un autre espace : spOpenFile ne sert
// qu'à la lecture (rendu à l'interface). La base commune, sp.owners, sp.pending ne sont que des indices :
// ils font tenter un scellement, une reprise, un message ; jamais une sortie.
const capsSent = { w: null, blobs: new Map() };
/** Capsules de la base recopiées dans le processus des secrets (seulement celles qui ont changé). */
async function syncCapsules() {
  const w = secrets.cur;
  if (capsSent.w !== w) {
    capsSent.w = w;
    capsSent.blobs = new Map();
  }
  const set = {};
  for (const [ws, b] of sp.blobs) if (capsSent.blobs.get(ws) !== b) set[ws] = b;
  const gone = [...capsSent.blobs.keys()].filter((ws) => !sp.blobs.has(ws));
  if (!Object.keys(set).length && !gone.length) return;
  await secretsCall('spCapsules', { set, gone });
  if (capsSent.w !== w) return;
  for (const [ws, b] of Object.entries(set)) capsSent.blobs.set(ws, b);
  for (const ws of gone) capsSent.blobs.delete(ws);
}
const anchorsObj = async () => Object.fromEntries(await readAnchor());
/** Espaces chiffrés dont la capsule cite chacun des éléments `ids` (verrouillés compris). */
async function citingOf(ids) {
  await syncCapsules();
  return secretsCall('spCiting', { ids: [...ids] });
}
/** État des capsules (génération, suspecte) d'après le repère : voir suspectOf (processus des secrets). */
async function capsuleStates() {
  await syncCapsules();
  return secretsCall('spCapsuleStates', { anchors: await anchorsObj() });
}
/**
 * Espaces chiffrés (autres que `except`) dont la capsule est illisible ou invérifiable (repère invalide,
 * absent, plus récent) : rien ne dit ce qu'elle cite, elle est donc supposée TOUT citer (épingle,
 * retrait du chiffrement refusé). Rend { espace: 'illisible' | 'invérifiable' }. Erreur : rejetée.
 */
async function unsureCapsules(except) {
  const out = {};
  for (const [w, st] of Object.entries(await capsuleStates())) {
    if (w === except || !st || !st.suspect) continue;
    out[w] = st.err || st.suspect === 'illisible' ? 'illisible' : 'invérifiable';
  }
  return out;
}
/**
 * Fichier `buf` de l'élément `id` (chemin `rel`), scellé par `from`, vers `to` (espace, ou null : en
 * clair). `drop` : `from` est l'espace dont la personne retire le chiffrement à l'instant. `check` :
 * vérifier seulement. Rend { buf, hash? } ; refus : erreur codée (code, ws), rien n'est ouvert.
 */
async function exitFile(id, rel, buf, from, to, { drop = false, check = false } = {}) {
  if (!sp.skLoaded || !secrets.cur) throw itemError('MG_SPACE_LOCKED', 'clé absente', { ws: from });
  await syncCapsules();
  const r = await secretsCall('spExit', { id, rel: relKey(rel), ctx: fileCtx(id, rel), buf, from, to: to || null, anchors: await anchorsObj(), unlocked: [...sp.unlocked], drop, left: sp.leaving.get(id) || null, check });
  if (!r || !r.ok) throw itemError((r && r.code) || 'MG_BADKEY', 'sortie refusée', { ws: (r && r.ws) || null });
  return r;
}
const EXIT_REFUSED = new Set(['MG_SPACE_LOCKED', 'MG_NO_RELEASE', 'MG_CITED', 'MG_SUSPECT', 'MG_V1_FOREIGN', 'MG_CAPSULE', 'MG_NOT_CITED']);
/** Ce qui empêche une sortie, dit à la personne (suite de « Ce document est encore chiffré… »). */
function exitWhy(code, ws) {
  const name = ws && spaceName(ws);
  const sp_ = name ? `l’espace « ${name} »` : 'un espace chiffré';
  switch (code) {
    case 'MG_CITED':
      return ` : il est aussi rangé dans ${sp_}, qui le garde chiffré`;
    case 'MG_SUSPECT':
      return ` : impossible de vérifier que le contenu de ${sp_} est le plus récent ; déverrouillez cet espace (l’avertissement dira quoi faire), puis réessayez`;
    case 'MG_V1_FOREIGN':
      return ` : un de ses fichiers est un ancien fichier chiffré (format d’avant la 3.63) de ${sp_}, qui ne cite pas ce document ; il n’est ni lu ni converti. S’il a bien été rangé dans cet espace (version précédente de Marginalia), remettez-le dans cet espace : il y sera relu`;
    case 'MG_CAPSULE':
      return ` : le contenu chiffré de ${sp_} est illisible, impossible de vérifier qu’il ne cite pas ce document`;
    case 'MG_NO_RELEASE':
      return name ? ` avec la clé de l’espace « ${name} », qui ne note pas sa sortie ; remettez-le dans cet espace, puis retirez-le de nouveau pour le rendre commun` : '';
    default:
      return '';
  }
}
/**
 * Sorties notées qui restent valables pour `wsId` : élément encore noté, sans espace, que la capsule ne cite
 * pas. Les listes en clair ne servent ici qu'à RETIRER des notes (au pire, un fichier reste scellé).
 */
function keptReleased(wsId) {
  const out = {};
  for (const [id, files] of Object.entries(sp.released.get(wsId) || {})) {
    if (sp.pending.has(id) && !sp.owners.has(id) && !(sp.cites.get(wsId) || EMPTY).has(id)) out[id] = files;
  }
  return spacesKit.cleanReleased(out);
}
/** L'élément n'attend plus de sortie (rendu, ou de nouveau dans un espace) : ses notes seront retirées des capsules. */
function forgetRelease(id) {
  for (const [ws, r] of sp.released) if (r && r[id]) sp.releasedDirty.add(ws);
}
/**
 * Sortie décidée à l'instant : l'élément `id` (sans espace) quitte l'espace ouvert `wsId`, dont la capsule
 * ne le cite plus. Chaque fichier scellé par cet espace (s'ouvrant à sa place avec sa clé) est noté avec
 * l'empreinte exacte de son chiffré ; un fichier MGLSPC1 est d'abord converti (lié à sa place). Les notes
 * vont dans la capsule, rescellée avant l'écriture de la base (voir flushReleased). Un fichier illisible
 * pour l'instant n'est pas noté : il le sera pendant cette session (sp.leaving), sinon il reste scellé.
 * Rend true si les notes ont changé.
 */
async function recordReleases(wsId, ids) {
  if (!spaceReady(wsId) || !secrets.cur) return false;
  const all = { ...(sp.released.get(wsId) || {}) };
  let changed = false;
  for (const id of ids) {
    if (sp.owners.has(id) || (sp.cites.get(wsId) || EMPTY).has(id)) continue;
    const rec = new Map(Array.isArray(all[id]) ? all[id] : []);
    for (const f of await filesOf(id)) {
      await withFileLock(f.full, async () => {
        try {
          let buf = await ioRead(f.full);
          if (!spacesKit.isSealed(buf) || (await sealOf(buf)) !== wsId) return;
          if (spacesKit.isLegacyFile(buf)) {
            await upgradeFileLocked(wsId, id, f.rel, f.full, buf);
            buf = await ioRead(f.full);
          }
          if (!isV2(buf)) return;
          await secretsCall('spFileHash', { wsId, buf, ctx: fileCtx(id, f.rel) }); // s'ouvre à cette place, avec cette clé
          const r = relKey(f.rel);
          const h = sha256hex(buf);
          if (rec.get(r) !== h) {
            rec.set(r, h);
            changed = true;
          }
        } catch (e) {
          if (!(e && e.code === 'ENOENT')) diag('espaces', 'sortie : fichier pas encore noté', e && (e.code || e.message));
        }
      });
    }
    if (rec.size) all[id] = [...rec];
  }
  if (changed) {
    sp.released.set(wsId, spacesKit.cleanReleased(all));
    sp.releasedDirty.add(wsId);
  }
  return changed;
}
/**
 * Capsules dont les sorties notées ont changé (espaces ouverts) : rescellées telles quelles (même contenu,
 * génération suivante) avec les notes encore valables, AVANT l'écriture de la base qui les porte. Rend les
 * espaces rescellés (leur repère suit la base). Espace verrouillé entre-temps : ses notes restent dans sa
 * capsule, retirées à sa prochaine ouverture (voir openSpaceContent).
 */
async function flushReleased() {
  const done = [];
  for (const wsId of [...sp.releasedDirty]) {
    sp.releasedDirty.delete(wsId);
    if (!spaceReady(wsId) || !sp.blobs.has(wsId) || !secrets.cur) continue;
    const want = keptReleased(wsId);
    const gen = (sp.gens.get(wsId) || 0) + 1;
    try {
      const r = await secretsCall('spResealCapsule', { wsId, blob: sp.blobs.get(wsId), gen, flags: capFlags(wsId), released: want });
      if (r.hash !== sp.hashes.get(wsId)) throw new Error('empreinte différente');
      sp.blobs.set(wsId, r.blob);
      sp.gens.set(wsId, gen);
      sp.released.set(wsId, want);
      done.push(wsId);
    } catch (e) {
      sp.releasedDirty.add(wsId);
      diag('espaces', 'sorties notées : capsule non rescellée', e && e.message);
      break;
    }
  }
  return done;
}
/** Base des espaces réécrite (notes de sortie d'abord dans les capsules, puis la base, puis le repère). */
async function saveSpacesDb() {
  const resealed = await flushReleased();
  await queueSave(composeDb(sp.base), sp.meta);
  if (resealed.length) await updateAnchor(resealed);
}
/** L'élément quitte sa liste d'attente : tout est à sa place (ou il reste scellé pour de bon). */
function settled(id) {
  sp.pending.delete(id);
  sp.leaving.delete(id);
  forgetRelease(id);
}
/** En-tête seul : le fichier est-il déjà à sa place (`target` : espace, ou null pour commun) ? */
async function fileAtPlace(f, target) {
  const h = await headOf(f.full).catch(() => null);
  if (!h) return false;
  const padded = Buffer.concat([h, Buffer.alloc(64)]);
  if (!target) return !spacesKit.isSealed(padded);
  return isV2(padded) && h.length >= 16 && h.subarray(8, 16).equals(await markOfSpace(target));
}
const MOVE = { suffix: '.mglm.tmp', crashTmp: 'move-tmp', crashDone: 'move-done' };
/**
 * Un fichier de l'élément `id` (verrou tenu) remis à sa place `target` (espace, ou null : commun).
 * `force` : espace (ouvert) dont la personne retire le chiffrement à l'instant, `id` étant un de ses
 * éléments (voir dropSpaceFiles) : ses fichiers sont rendus lisibles ; un fichier de l'élément scellé par
 * un autre espace lui est d'abord transféré (scellé). Lève une erreur codée si le fichier ne peut pas y
 * aller maintenant (illisible, espace verrouillé, sortie non notée, endommagé, en clair inattendu).
 */
async function reconcileFileLocked(id, f, target, { force = null } = {}) {
  let buf;
  try {
    buf = await ioRead(f.full);
  } catch (e) {
    if (e && e.code === 'ENOENT') return; // supprimé entre-temps
    throw e;
  }
  const ctx = fileCtx(id, f.rel);
  try {
    if (!spacesKit.isSealed(buf)) {
      if (!target) return;
      if (!sp.pending.has(id)) throw itemError('MG_PLAIN', 'fichier en clair inattendu');
      const plain = decodeIn(buf);
      try {
        const digest = sha256hex(plain);
        const copy = exactBytes(plain);
        const out = bufOf(await secretsCallWiping('spSealFile', { wsId: target, buf: copy, ctx }, copy));
        await replaceVerified(f.full, out, async (back) => isV2(back) && (await secretsCall('spFileHash', { wsId: target, buf: back, ctx })) === digest, MOVE);
      } finally {
        if (plain !== buf) plain.fill(0);
      }
      return;
    }
    if (!sp.skLoaded || !secrets.cur) throw itemError('MG_SPACE_LOCKED', 'clé absente', { ws: target });
    const from = await sealOf(buf);
    if (from === QUARANTINE) return; // dossier en quarantaine : voir recoverQuarantined
    if (!from) throw itemError('MG_BADKEY', 'fichier endommagé ou chiffré avec une autre clé');
    const legacy = spacesKit.isLegacyFile(buf);
    // Scellé → scellé (autre espace) : rescellé par le processus des secrets, sous la règle de sortie.
    const transfer = async (to, drop) => {
      const r = await exitFile(id, f.rel, buf, from, to, { drop });
      await replaceVerified(f.full, bufOf(r.buf), async (back) => isV2(back) && (await secretsCall('spFileHash', { wsId: to, buf: back, ctx })) === r.hash, MOVE);
    };
    if (target) {
      if (from !== target) return await transfer(target, false);
      if (legacy) await upgradeFileLocked(target, id, f.rel, f.full, buf); // conversion (même espace)
      return;
    }
    let drop = false;
    if (force) {
      // Retrait du chiffrement de `force` : un fichier scellé par un AUTRE espace lui est d'abord transféré,
      // sous la règle (cet autre espace ne cite plus l'élément) ; s'il le cite, le fichier est à lui et
      // reste où il est. Un fichier de `force` que la capsule d'un autre espace cite lui est transféré
      // (scellé), jamais rendu lisible.
      if (from !== force) {
        try {
          await transfer(force, false);
        } catch (e) {
          // À cet autre espace (il cite l'élément), ou ancien fichier MGLSPC1 qu'il ne cite pas : laissé tel
          // quel, scellé (jamais rendu lisible par ce retrait) ; le reste de l'élément suit.
          if (e && ((e.code === 'MG_CITED' && e.ws === from) || e.code === 'MG_V1_FOREIGN')) return;
          throw e;
        }
        return await reconcileFileLocked(id, f, null, { force });
      }
      // Un élément qu'un autre espace chiffré cite aussi ne va pas jusqu'ici (retrait refusé, voir
      // dropSpaceFiles) ; s'il y arrivait, la règle de sortie le garderait scellé (MG_CITED).
      drop = true;
    }
    const plain = bufOf((await exitFile(id, f.rel, buf, from, null, { drop })).buf);
    try {
      const digest = sha256hex(plain);
      const out = encodeOut(plain);
      await replaceVerified(
        f.full,
        out,
        async (back) => {
          if (spacesKit.isSealed(back)) return false;
          const p = decodeIn(back);
          try {
            return sha256hex(p) === digest;
          } finally {
            if (p !== back) p.fill(0);
          }
        },
        MOVE,
      );
      if (out !== plain) out.fill(0);
    } finally {
      plain.fill(0);
    }
  } finally {
    buf.fill(0);
  }
}
/**
 * Fichiers de l'élément `id` remis à sa place voulue. Rend { done } (tout est à sa place) ou { done:
 * false, why: { code, ws? } } : rien n'est jamais sauté en silence, l'élément reste noté s'il l'était.
 */
async function reconcileItem(id, again = true) {
  const target = sp.owners.get(id) || null;
  if (target && !spaceReady(target)) return { done: false, why: { code: 'MG_SPACE_LOCKED', ws: target } };
  let all;
  try {
    all = await ioList(path.join(libraryRoot(), id));
  } catch (e) {
    diag('espaces', 'dossier d’un élément illisible', e && (e.code || e.message));
    return { done: false, why: { code: (e && e.code) || 'EIO' } };
  }
  let why = null;
  for (const f of all) {
    // Restes d'écritures interrompues (*.tmp) : supprimés au lancement après une heure (cleanStaleTemp).
    if (f.rel.endsWith('.tmp')) continue;
    if (backupBusy || savesBlocked) return { done: false, why: { code: 'BUSY' } };
    if ((sp.owners.get(id) || null) !== target) return { done: false, why: { code: 'CHANGED' } };
    if (await fileAtPlace(f, target)) continue;
    await withFileLock(f.full, async () => {
      try {
        await reconcileFileLocked(id, f, target);
      } catch (e) {
        if (!why || why.code === 'MG_NO_RELEASE') why = { code: (e && e.code) || 'EIO', ws: e && e.ws };
        diag('espaces', 'fichier pas encore à sa place', e && (e.code || e.message));
      }
    });
  }
  // Sortie décidée pendant cette session, un fichier pas encore noté (illisible au moment de la décision,
  // ou réécrit depuis) : noté maintenant, l'espace étant ouvert, puis une seconde passe.
  // La règle de sortie lit la note dans la capsule SCELLÉE : rescellée et écrite (base, puis repère) avant.
  if (why && why.code === 'MG_NO_RELEASE' && again && sp.leaving.get(id) === why.ws && sp.base != null && (await recordReleases(why.ws, [id]))) {
    await saveSpacesDb();
    return reconcileItem(id, false);
  }
  return why ? { done: false, why } : { done: true };
}
/**
 * Éléments notés (sp.pending) : fichiers remis à leur place. Rend true si la liste a changé (la base doit
 * être réécrite). La personne est prévenue, une fois par document et par cause, de ce qui résiste.
 */
const blockedSaid = new Map(); // id → cause déjà dite (cette session)
async function reconcilePending() {
  if (!sp.pending.size || !sp.skLoaded || !secrets.cur) return false;
  let changed = false;
  const blocked = new Map();
  for (const id of [...sp.pending]) {
    if (backupBusy || savesBlocked) break;
    const r = await reconcileItem(id);
    if (r.done) {
      settled(id);
      blockedSaid.delete(id);
      changed = true;
    } else {
      // Sortie que la capsule (ouverte) de l'espace ne note pas : rien ne l'autorise, et rien ne le fera
      // plus (seule une nouvelle sortie le peut). L'élément n'attend plus ; ses fichiers restent scellés.
      // De même : cité par un autre espace (il y sera rangé à son ouverture), ancien fichier d'un autre
      // espace, espace voulu qui ne le cite pas (liste des propriétaires fausse).
      // Cité par un espace OUVERT (rangé là aussi) : la personne peut l'en retirer à tout moment ; l'élément
      // attend, et sort dès que plus rien ne le cite (sa sortie de l'espace quitté est déjà notée).
      const waits = r.why.code === 'MG_CITED' && r.why.ws && sp.unlocked.has(r.why.ws);
      if (!waits && ['MG_NO_RELEASE', 'MG_CITED', 'MG_V1_FOREIGN', 'MG_NOT_CITED'].includes(r.why.code)) {
        settled(id);
        changed = true;
      }
      // `common` : l'élément est noté commun, sa fiche (titre, notes) est donc dans la base commune.
      blocked.set(id, { ...r.why, common: !sp.owners.has(id) });
    }
  }
  reportBlocked(blocked);
  return changed;
}
function reportBlocked(blocked) {
  const io = [];
  const bad = [];
  const kept = new Map(); // espace → éléments qui restent scellés (sortie non notée)
  const other = new Map(); // « code espace » → éléments que la règle de sortie retient (voir exitWhy)
  let code = '';
  for (const [id, why] of blocked) {
    // Espace verrouillé : rien à dire ici, la lecture du fichier dit quel espace ouvrir.
    if (['MG_SPACE_LOCKED', 'BUSY', 'CHANGED', 'MG_NOT_CITED'].includes(why.code) || blockedSaid.get(id) === why.code) continue;
    blockedSaid.set(id, why.code);
    if (why.code === 'MG_NO_RELEASE') kept.set(why.ws, [...(kept.get(why.ws) || []), id]);
    else if (['MG_CITED', 'MG_SUSPECT', 'MG_V1_FOREIGN', 'MG_CAPSULE'].includes(why.code)) {
      const key = `${why.code} ${why.ws || ''} ${why.common ? 'c' : ''}`;
      other.set(key, [...(other.get(key) || []), id]);
    }
    else if (why.code === 'MG_BADKEY' || why.code === 'MG_PLAIN') bad.push(id);
    else {
      io.push(id);
      code = code || why.code;
    }
  }
  if (io.length) {
    notify(
      `${io.length > 1 ? 'Des documents n’ont' : 'Un document n’a'} pas encore pu changer de place{éléments}. ${io.length > 1 ? 'Un de leurs fichiers' : 'Un de ses fichiers'} ne peut pas être lu pour l’instant (${code}). ` +
        'Rien n’est perdu : les fichiers restent où ils sont, et Marginalia réessaie à chaque enregistrement et à chaque déverrouillage.',
      'error',
      io,
    );
  }
  if (bad.length) {
    notify(
      `Fichier endommagé, chiffré avec une autre clé, ou en clair là où un fichier chiffré est attendu{éléments}. ` +
        'Il est laissé tel quel sur le disque, sans être lu ; restaurer une sauvegarde peut le remplacer.',
      'error',
      bad,
    );
  }
  for (const [ws, ids] of kept) {
    const name = spaceName(ws);
    const where = name ? `l’espace « ${name} »` : 'un espace chiffré';
    notify(
      `${ids.length > 1 ? 'Des documents restent chiffrés' : 'Un document reste chiffré'}{éléments} : ${ids.length > 1 ? 'ils sont rangés' : 'il est rangé'} hors de ${where}, mais la sortie n’est pas notée dans le contenu chiffré de cet espace ` +
        '(un de ses fichiers ne pouvait pas être lu au moment où il en est sorti, liste modifiée sur le disque, copie plus ancienne remise en place, ou version précédente de Marginalia). ' +
        `Rien n’est perdu : ${ids.length > 1 ? 'ils restent lisibles' : 'il reste lisible'} quand cet espace est déverrouillé. Pour ${ids.length > 1 ? 'les' : 'le'} rendre ${ids.length > 1 ? 'communs' : 'commun'}, remettez-${ids.length > 1 ? 'les' : 'le'} dans cet espace, puis retirez-${ids.length > 1 ? 'les' : 'le'} de nouveau.`,
      'error',
      ids,
    );
  }
  // Fiche dans la base commune : seul le fichier reste chiffré, on ne dit pas « rien n'est perdu » comme si
  // le document entier était protégé.
  for (const [key, ids] of other) {
    const [c, ws, common] = key.split(' ');
    const many = ids.length > 1;
    if (common)
      notify(
        `${many ? 'Ces documents sont' : 'Ce document est'} dans la base commune (titre, notes, liens, lisibles sans mot de passe){éléments}, mais ${many ? 'leurs fichiers restent chiffrés' : 'son fichier reste chiffré'}${exitWhy(c, ws || null)}.`,
        'error',
        ids,
      );
    else notify(`${many ? 'Des documents restent chiffrés' : 'Un document reste chiffré'}{éléments}${exitWhy(c, ws || null)}. Rien n’est perdu.`, 'error', ids);
  }
}
/**
 * Retrait du chiffrement de `wsId` (demandé à l'instant, l'espace ouvert) : chaque fichier de ses
 * éléments est rendu lisible, vérifié, AVANT que la capsule ne disparaisse. Les éléments sont d'abord
 * notés (sp.pending) et la base écrite : une coupure au milieu laisse l'espace chiffré et ses éléments
 * lisibles (un fichier en clair d'un élément noté est accepté), et ce qui a été rendu est rescellé au
 * prochain enregistrement ou déverrouillage. Un fichier qui résiste arrête le retrait : ce qui a déjà été
 * rendu est rescellé tout de suite, l'espace reste chiffré, la personne sait quel document bloque.
 */
async function dropSpaceFiles(wsId) {
  // Éléments de l'espace : cités par sa capsule (sp.owners est refait d'après elle à l'ouverture), ou
  // nouveaux de cette session. Un élément qui en est sorti n'est rendu que si sa sortie est notée (comme
  // toujours : la liste des éléments notés, en clair, ne décide de rien).
  // Les éléments que la capsule cite comptent toujours, quoi que dise sp.owners (liste en clair de la base :
  // un autre espace qui y serait noté ne fait pas sortir un élément de ce contrôle).
  const owned = [...new Set([...ownedBy(wsId), ...(sp.cites.get(wsId) || EMPTY)])];
  // Élément de l'espace qu'un autre espace chiffré range aussi (sa capsule le cite, verrouillé ou non) :
  // le retrait est refusé, rien ne change. Le rendre lisible ou le passer à l'autre espace serait une
  // décision que la personne n'a pas prise (et, l'autre espace verrouillé, son titre irait dans la base
  // commune) ; elle choisit en le retirant de l'un des deux espaces. Une capsule illisible ou
  // invérifiable est supposée tout citer : refusé aussi, tant qu'elle l'est.
  if (owned.length) {
    const unsure = Object.entries(await unsureCapsules(wsId));
    if (unsure.length) {
      const [other, why] = unsure[0];
      const name = spaceName(wsId);
      const oname = spaceName(other);
      notify(
        `Le chiffrement de ${name ? `l’espace « ${name} »` : 'cet espace'} n’a pas été retiré : le contenu chiffré de ${oname ? `l’espace « ${oname} »` : 'un autre espace chiffré'} est ${why === 'illisible' ? 'illisible' : 'impossible à vérifier'}, ` +
          `rien ne dit qu’il ne range pas aussi des documents de cet espace. Rien n’a changé. ` +
          (why === 'illisible' ? 'Restaurez une sauvegarde récente de la base, puis réessayez.' : `Déverrouillez ${oname ? `« ${oname} »` : 'cet autre espace'} (l’avertissement dira quoi faire), puis réessayez.`),
        'error',
      );
      throw refusal(why === 'illisible' ? 'MG_CAPSULE' : 'MG_SUSPECT', { ws: other });
    }
    const { citing } = await citingOf(owned);
    const shared = new Map(); // autre espace → éléments
    for (const id of owned) {
      for (const w of citing[id] || []) {
        if (w === wsId) continue;
        if (!shared.has(w)) shared.set(w, []);
        shared.get(w).push(id);
        break;
      }
    }
    if (shared.size) {
      const [other, ids] = [...shared][0];
      const all = [...shared.values()].flat();
      const name = spaceName(wsId);
      const oname = spaceName(other);
      const many = all.length > 1;
      notify(
        `Le chiffrement de ${name ? `l’espace « ${name} »` : 'cet espace'} n’a pas été retiré : ${many ? 'des documents sont' : 'un document est'} aussi ${many ? 'rangés' : 'rangé'} dans l’espace chiffré ${oname ? `« ${oname} »` : 'un autre espace chiffré'}{éléments}. ` +
          `Rien n’a changé. Pour retirer le chiffrement, ${sp.unlocked.has(other) ? '' : `déverrouillez ${oname ? `« ${oname} »` : 'cet autre espace'} et `}retirez ${many ? 'ces documents' : 'ce document'} de l’un des deux espaces : ` +
          `${many ? 'ils resteront chiffrés' : 'il restera chiffré'} dans l’autre, ou ${many ? 'deviendront lisibles' : 'deviendra lisible'} avec le reste.`,
        'error',
        ids.length === all.length ? ids : all,
      );
      throw refusal('MG_CITED', { ws: other });
    }
  }
  const leaving = [...sp.pending].filter((id) => !sp.owners.has(id));
  // Écrit de la base commune encore chiffré avec la clé de cet espace, sans sortie notée : il ne serait
  // plus lisible une fois l'espace ordinaire, et rien n'autorise à l'écrire en clair. Le retrait attend
  // que la personne le remette dans l'espace (il est alors rendu avec le reste).
  const markW = await markOfSpace(wsId);
  const stuck = [];
  for (const id of commonFileIds()) {
    if (sp.owners.has(id)) continue;
    for (const f of await filesOf(id)) {
      const h = await headOf(f.full).catch(() => null);
      if (!h || h.length < 16 || !spacesKit.isSealed(Buffer.concat([h, Buffer.alloc(64)])) || !h.subarray(8, 16).equals(markW)) continue;
      const buf = await ioRead(f.full).catch(() => null);
      if (buf && (await exitFile(id, f.rel, buf, wsId, null, { check: true }).then(() => true, () => false))) continue;
      stuck.push(id);
      break;
    }
  }
  if (stuck.length) {
    const name = spaceName(wsId);
    notify(
      `Le chiffrement de l’espace n’a pas été retiré : ${stuck.length > 1 ? 'des documents rangés' : 'un document rangé'} hors de ${name ? `l’espace « ${name} »` : 'cet espace'} ${stuck.length > 1 ? 'sont encore chiffrés' : 'est encore chiffré'} avec sa clé{éléments}, sans sortie notée. ` +
        `Remettez-${stuck.length > 1 ? 'les' : 'le'} dans l’espace, puis retirez le chiffrement : ${stuck.length > 1 ? 'ils seront rendus' : 'il sera rendu'} lisible${stuck.length > 1 ? 's' : ''} avec le reste.`,
      'error',
      stuck,
    );
    throw refusal('MG_STILL_SEALED');
  }
  const ids = [...owned, ...leaving];
  if (!ids.length) return;
  for (const id of owned) sp.pending.add(id);
  if (sp.base != null && owned.length) await queueSave(composeDb(sp.base), sp.meta);
  for (const id of ids) {
    try {
      for (const f of await ioList(path.join(libraryRoot(), id))) {
        if (f.rel.endsWith('.tmp')) continue;
        if (await fileAtPlace(f, null)) continue;
        await withFileLock(f.full, async () => {
          try {
            await reconcileFileLocked(id, f, null, { force: owned.includes(id) ? wsId : null });
          } catch (e) {
            // Élément sorti : fichier d'un autre espace, ou sortie non notée : pas concerné par ce retrait.
            if (!(e && EXIT_REFUSED.has(e.code) && !owned.includes(id))) throw e;
          }
        });
      }
    } catch (e) {
      diag('espaces', 'retrait du chiffrement arrêté', e && (e.code || e.message));
      await reconcilePending().catch(() => {});
      const why = e && EXIT_REFUSED.has(e.code) ? exitWhy(e.code, e.ws) : '';
      notify(
        why
          ? `Le chiffrement de l’espace n’a pas été retiré : un document ne peut pas en sortir{éléments}${why}. L’espace reste chiffré et rien n’est perdu.`
          : `Le chiffrement de l’espace n’a pas été retiré : un fichier ne peut pas être rendu lisible{éléments} (${(e && e.code) || 'erreur'}). ` +
              'L’espace reste chiffré et rien n’est perdu ; réessayez quand le fichier sera de nouveau accessible.',
        'error',
        [id],
      );
      throw e;
    }
  }
}
const spaceReady = (ws) => sp.skLoaded && sp.unlocked.has(ws);
const spaceReadyAny = () => sp.skLoaded && !!secrets.cur && sp.unlocked.size > 0;

// ── Dossiers orphelins de la bibliothèque : quarantaine scellée ──
// Avant la 3.63, un élément créé dans un espace chiffré ouvert était d'abord écrit EN CLAIR ; un arrêt
// brutal avant l'enregistrement de la base le laissait là pour de bon, cité nulle part (ni base, ni
// capsule). Un tel dossier n'est jamais supprimé (il peut être la seule copie d'un texte) : ses fichiers
// en clair sont scellés sur place, avec la clé maîtresse des espaces, dans une « quarantaine » (pseudo-
// espace qui n'est l'id d'aucun espace). Le dossier est d'abord noté dans quarantaine.json ; chaque
// fichier scellé est écrit à côté, relu et vérifié, puis renommé à la place de l'original.
// Pourquoi sceller plutôt que seulement lister : ces fichiers sont, presque toujours, du contenu d'un
// espace chiffré resté en clair ; les laisser lisibles sur le disque est précisément ce que le chiffrement
// des espaces doit empêcher. Le prix : les relire demande la clé. Retour : un dossier en quarantaine que la
// base commune cite (sauvegarde restaurée, corbeille) est rendu commun, un dossier que la capsule d'un
// espace ouvert cite passe à cet espace — dès que la clé est là (déverrouillage d'un espace, enregistrement
// qui le cite, lecture du fichier, ou Réglages › Quarantaine chiffrée, avec le mot de passe des espaces ou leur clé de secours).
// Sans la clé, la lecture d'un tel fichier le dit (MG_QUARANTINE), et le choix d'un nouveau mot de passe
// est refusé tant que la quarantaine n'est pas vide (elle deviendrait illisible pour de bon).
// Restes d'écritures interrompues (*.tmp) : supprimés au lancement après une heure (cleanStaleTemp,
// dossiers orphelins compris) ; un reste encore là au balayage est scellé avec le reste du dossier.
// Prudence : seulement si des espaces chiffrés existent et que la clé est là ; jamais un dossier cité
// (même par une copie de secours, même sous forme de simple mention dans le texte de la base), jamais
// un dossier dont un fichier a moins d'une heure (revérifié dans le verrou de chaque fichier), jamais un
// fichier déjà chiffré.
const QUARANTINE = '#quarantaine';
const QUARANTINE_RESERVED = new Set(['collab']); // dossiers de la bibliothèque qui ne sont pas des éléments
const ORPHAN_MIN_AGE_MS = E2E && /^\d+$/.test(String(process.env.MARGINALIA_E2E_ORPHAN_AGE_MS || '')) ? Number(process.env.MARGINALIA_E2E_ORPHAN_AGE_MS) : 3600000;
const quarantineFile = () => path.join(userData(), 'quarantaine.json');
const quarantine = { swept: false, mark: null, keyId: null };
/** quarantaine.json : dossiers notés, et marque publique (en-tête) de leurs fichiers scellés, si connue. */
async function readQuarantineFile() {
  try {
    const j = JSON.parse(await fsp.readFile(quarantineFile(), 'utf8'));
    return {
      ids: new Set(Array.isArray(j.ids) ? j.ids.filter((id) => spacesKit.isSpaceId(id)) : []),
      mark: typeof j.mark === 'string' && /^[0-9a-f]{16}$/.test(j.mark) ? j.mark : null,
    };
  } catch {
    return { ids: new Set(), mark: null };
  }
}
async function readQuarantine() {
  return (await readQuarantineFile()).ids;
}
async function writeQuarantine(ids) {
  if (!ids.size) return fsp.rm(quarantineFile(), { force: true });
  let mark = null;
  if (sp.skLoaded && secrets.cur) mark = await quarantineMark().then((m) => m.toString('hex'), () => null);
  if (!mark) mark = (await readQuarantineFile()).mark;
  await writeAtomic(quarantineFile(), Buffer.from(JSON.stringify({ v: 1, ids: [...ids].sort(), ...(mark ? { mark } : {}) }), 'utf8'));
}
function quarantineMark() {
  return markOfSpace(QUARANTINE);
}
function quarantineError() {
  const e = new Error(
    'Ce fichier est en quarantaine chiffrée (dossier retrouvé en clair, cité nulle part, scellé par précaution). Il redevient lisible dès qu’un espace chiffré est déverrouillé, ou depuis Réglages › Quarantaine chiffrée, avec le mot de passe des espaces chiffrés ou leur clé de secours.',
  );
  e.code = 'MG_QUARANTINE';
  return e;
}
async function headOf(full, n = 16) {
  const fh = await fsp.open(full, 'r');
  try {
    const b = Buffer.alloc(n);
    const { bytesRead } = await fh.read(b, 0, n, 0);
    return b.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
const sealedHead = (h) => h.length >= 8 && (spacesKit.isSealed(Buffer.concat([h, Buffer.alloc(64)])) || vault.isSealed(Buffer.concat([h, Buffer.alloc(64)])));
const inQuarantine = (h, mark) => h.length >= 16 && spacesKit.isSealed(Buffer.concat([h, Buffer.alloc(64)])) && h.subarray(8, 16).equals(mark);
const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
/** Textes où un identifiant peut être cité : base du disque, dernière base reçue, toutes les copies de secours. */
async function citingTexts() {
  const main = await readDbFile(dbPath());
  if (!main.ok && !main.missing) return null; // base illisible : rien n'est décidé
  const out = main.ok ? [main.text] : [];
  if (sp.base != null) out.push(sp.base);
  for (const f of await backupDbFiles()) {
    const r = await readDbFile(f);
    if (r.ok) out.push(r.text);
    else if (!r.missing) return null; // une copie illisible (verrouillée…) pourrait citer un dossier
  }
  return out;
}
/**
 * Fichier en clair `buf` (verrou tenu) scellé à sa place pour `wsId` (espace, ou quarantaine), avec la
 * suite vérifiée de replaceVerified ; l'heure de modification d'origine est gardée.
 */
async function sealInPlaceLocked(wsId, id, f, buf, st) {
  const ctx = fileCtx(id, f.rel);
  const digest = sha256hex(buf);
  const copy = exactBytes(buf);
  const out = bufOf(await secretsCallWiping('spSealFile', { wsId, buf: copy, ctx }, copy));
  await replaceVerified(f.full, out, async (back) => spacesKit.isSealed(back) && !spacesKit.isLegacyFile(back) && (await secretsCall('spFileHash', { wsId, buf: back, ctx })) === digest, {
    suffix: '.mglq.tmp',
    times: st,
  });
}
/** Balayage (une fois par session, après un déverrouillage). Rend le nombre de fichiers scellés. */
async function sweepOrphans() {
  if (quarantine.swept || !sp.ks || !sp.blobs.size || !spaceReadyAny()) return 0;
  if (isLocked() || savesBlocked || backupBusy || (sec.migration && sec.migration.running) || (sec.ks && sec.ks.migration)) return 0;
  quarantine.swept = true;
  // Premier tri, rapide : mots de la base du disque et de la dernière base reçue.
  const main = await readDbFile(dbPath());
  if (!main.ok) return 0;
  const words = new Set();
  for (const t of [main.text, sp.base || '']) for (const m of t.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]*/g)) words.add(m[0]);
  const candidates = [];
  for (const d of await fsp.readdir(libraryRoot(), { withFileTypes: true }).catch(() => [])) {
    const id = d.name;
    if (!d.isDirectory() || !spacesKit.isSpaceId(id) || QUARANTINE_RESERVED.has(id)) continue;
    if (words.has(id) || sp.owners.has(id) || sp.pending.has(id) || sp.fresh.has(id)) continue;
    candidates.push(id);
  }
  if (!candidates.length) return 0;
  // Puis, pour les rares dossiers restants : toute mention, dans la base et dans chaque copie de secours.
  const texts = await citingTexts();
  if (!texts) return 0;
  const mark = await quarantineMark();
  const listed = await readQuarantine();
  const fresh = (st) => Date.now() - st.mtimeMs < ORPHAN_MIN_AGE_MS;
  let sealed = 0;
  let folders = 0;
  for (const id of candidates) {
    if (texts.some((t) => t.includes(id))) continue;
    if (!spaceReadyAny() || backupBusy || savesBlocked) break; // verrouillé, ou restauration commencée, entre-temps
    const dir = path.join(libraryRoot(), id);
    const all = await zipkit.listFiles(dir).catch(() => null);
    if (!all || !all.length) continue;
    const stats = await Promise.all(all.map((f) => fsp.lstat(f.full).catch(() => null)));
    if (stats.some((x) => !x || !x.isFile() || fresh(x))) continue; // récent, ou lien : pas touché
    const plain = [];
    for (const f of all) {
      if (f.rel.endsWith('.mglq.tmp')) await fsp.rm(f.full, { force: true }).catch(() => {}); // copie chiffrée d'un arrêt (l'original est là)
      else if (!sealedHead(await headOf(f.full).catch(() => Buffer.alloc(0)))) plain.push(f); // restes .tmp en clair compris
    }
    if (!plain.length) continue;
    const added = !listed.has(id);
    if (added) {
      listed.add(id);
      await writeQuarantine(listed); // noté AVANT le premier fichier scellé
    }
    let n = 0;
    for (const f of plain) {
      await withFileLock(f.full, async () => {
        let buf = null;
        try {
          // Tests : fichier modifié entre le premier tri et ce verrou.
          if (FAULTS.length && fault('touch', f.full)) await fsp.utimes(f.full, new Date(), new Date()).catch(() => {});
          const st = await fsp.lstat(f.full);
          if (!st.isFile() || fresh(st)) return; // écrit entre-temps : laissé
          buf = await ioRead(f.full);
          if (sealedHead(buf.subarray(0, 16))) return;
          await sealInPlaceLocked(QUARANTINE, id, f, buf, st);
          if (!inQuarantine(await headOf(f.full), mark)) throw new Error('relecture : marque inattendue');
          n++;
          crashPoint('orphan-sealed');
        } catch (e) {
          diag('espaces', 'quarantaine d’un fichier orphelin', e && (e.code || e.message));
        } finally {
          if (buf) buf.fill(0);
        }
      });
    }
    if (!n && added) {
      // Rien de scellé (fichier modifié entre-temps, ou illisible) : le dossier n'est pas en quarantaine.
      // Retiré de la liste seulement si aucun de ses fichiers ne porte la marque.
      let any = false;
      for (const f of all) if (inQuarantine(await headOf(f.full).catch(() => Buffer.alloc(0)), mark)) any = true;
      if (!any) {
        listed.delete(id);
        await writeQuarantine(listed);
      }
    }
    sealed += n;
    if (n) folders++;
  }
  if (sealed) {
    diag('espaces', 'dossiers orphelins mis en quarantaine', { fichiers: sealed });
    notify(
      `${folders > 1 ? `${folders} dossiers retrouvés` : 'Un dossier retrouvé'} en clair dans la bibliothèque, cité${folders > 1 ? 's' : ''} nulle part (reste probable d’un arrêt brutal pendant l’ajout à un espace chiffré) : ` +
        'scellé par précaution, en quarantaine chiffrée, jamais supprimé. Voir Réglages › Quarantaine chiffrée.',
      'info',
    );
  }
  return sealed;
}
/** Livres, écrits ET fichiers de la corbeille de la base commune : ce qui fait sortir un dossier de quarantaine. */
function commonFileIds() {
  const out = mainFileIds();
  let db;
  try {
    db = sp.base == null ? null : JSON.parse(sp.base);
  } catch {
    return out;
  }
  for (const t of db && Array.isArray(db.trash) ? db.trash : []) for (const f of t && Array.isArray(t.files) ? t.files : []) if (f && typeof f.ownerId === 'string') out.add(f.ownerId);
  return out;
}
/**
 * Dossiers en quarantaine cités entre-temps reprennent leur place (clé maîtresse chargée) : par la capsule
 * d'un espace ouvert (passés à l'espace, sans jamais être en clair) ou par la base commune, corbeille
 * comprise (rendus communs). Chaque fichier : écrit à côté, relu et vérifié (empreinte du contenu en
 * clair), renommé, dossier synchronisé. Un dossier qui n'a plus de fichier en quarantaine quitte la liste.
 * Rend { recovered (fichiers), left (dossiers encore en quarantaine) }.
 */
async function recoverQuarantined() {
  const listed = await readQuarantine();
  if (!listed.size || !sp.skLoaded || !secrets.cur) return { recovered: 0, left: listed.size };
  const mark = await quarantineMark();
  const common = commonFileIds();
  let changed = false;
  let recovered = 0;
  for (const id of [...listed]) {
    if (backupBusy || savesBlocked) break; // restauration en cours
    const owner = sp.owners.get(id);
    const to = owner && sp.unlocked.has(owner) ? owner : !owner && common.has(id) ? null : undefined;
    if (to === undefined) continue; // cité nulle part (ou par un espace verrouillé) : reste
    let all;
    try {
      all = await ioList(path.join(libraryRoot(), id));
    } catch (e) {
      diag('espaces', 'sortie de quarantaine : dossier illisible', e && (e.code || e.message));
      continue;
    }
    let left = 0;
    for (const f of all) {
      if (f.rel.endsWith('.mglq.tmp') || f.rel.endsWith('.mglr.tmp')) continue;
      await withFileLock(f.full, async () => {
        try {
          const buf = await ioRead(f.full).catch((e) => {
            if (e && e.code === 'ENOENT') return null;
            throw e;
          });
          if (!buf || !inQuarantine(buf.subarray(0, 16), mark)) return;
          const ctx = fileCtx(id, f.rel);
          const digest = await secretsCall('spFileHash', { wsId: QUARANTINE, buf, ctx });
          if (to) {
            const r = await exitFile(id, f.rel, buf, QUARANTINE, to);
            if (r.hash !== digest) throw new Error('transfert : empreinte différente');
            await replaceVerified(f.full, bufOf(r.buf), async (back) => isV2(back) && (await secretsCall('spFileHash', { wsId: to, buf: back, ctx })) === digest, {
              suffix: '.mglr.tmp',
            });
          } else {
            const plain = bufOf((await exitFile(id, f.rel, buf, QUARANTINE, null)).buf);
            try {
              const out = encodeOut(plain);
              await replaceVerified(
                f.full,
                out,
                async (back) => {
                  if (spacesKit.isSealed(back)) return false;
                  const p = decodeIn(back);
                  try {
                    return sha256hex(p) === digest;
                  } finally {
                    if (p !== back) p.fill(0);
                  }
                },
                { suffix: '.mglr.tmp' },
              );
              if (out !== plain) out.fill(0);
            } finally {
              plain.fill(0);
            }
          }
          recovered++;
        } catch (e) {
          left++;
          diag('espaces', 'sortie de quarantaine', e && (e.code || e.message));
        }
      });
    }
    if (!left) {
      listed.delete(id);
      changed = true;
    }
  }
  if (changed) await writeQuarantine(listed);
  if (recovered) diag('espaces', 'sortis de quarantaine', { fichiers: recovered });
  return { recovered, left: listed.size };
}
/** Drapeaux de la prochaine capsule de l'espace (voir spaces.cjs). */
const capFlags = (wsId) => (sp.v2.has(wsId) ? spacesKit.FILES_V2 : 0);
async function syncDir(dir) {
  let fh;
  try {
    fh = await fsp.open(dir, 'r');
    await fh.sync();
  } catch {
    /* Windows : un dossier ne s'ouvre pas ainsi ; le renommage y est déjà durable */
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}
/** Dossier d'un élément, récursivement (pannes simulées dans les tests). Absent : liste vide. */
function ioList(dir) {
  if (FAULTS.length && fault('list', dir)) return Promise.reject(busyError(dir));
  return zipkit.listFiles(dir);
}
/**
 * Remplace `full` par `out` sans jamais laisser l'original abîmé : copie écrite à côté (`full + suffix`),
 * fsync, RELUE sur le disque et vérifiée par `verify(octets relus)` (vrai attendu ; une exception vaut
 * refus), renommée à la place, dossier synchronisé. `times` : heures d'origine gardées. Échec : la copie
 * est retirée, l'original reste tel quel, l'erreur remonte.
 */
async function replaceVerified(full, out, verify, { suffix, times, crashTmp, crashDone } = {}) {
  const tmp = full + suffix;
  if (FAULTS.length && fault('stall', full)) await sleep(SLOW_MS); // tests : décision prise, copie pas encore écrite
  try {
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(out);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (FAULTS.length && fault('tmpflip', full)) {
      const b = await fsp.readFile(tmp);
      b[b.length - 1] ^= 0x01;
      await fsp.writeFile(tmp, b);
    }
    if (crashTmp) crashPoint(crashTmp);
    const back = await ioRead(tmp);
    if (!(await verify(back))) throw new Error('relecture : contenu différent');
    if (times) await fsp.utimes(tmp, times.atime, times.mtime).catch(() => {});
    await fsp.rename(tmp, full);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await syncDir(path.dirname(full));
  if (crashDone) crashPoint(crashDone);
}
/**
 * Fichier MGLSPC1 (verrou tenu) converti en MGLSPC2 : version convertie par le processus des secrets
 * (rouverte et comparée là-bas), écrite à côté (.mgl2.tmp, fsync), RELUE sur le disque et vérifiée
 * (format, empreinte du contenu en clair), puis renommée à la place de l'original. Un arrêt à n'importe
 * quel moment laisse l'original ou la version convertie, lisibles l'un comme l'autre.
 */
async function upgradeFileLocked(wsId, id, rel, full, buf) {
  const ctx = fileCtx(id, rel);
  await syncCapsules();
  const r = await secretsCall('spUpgradeFile', { wsId, buf, ctx, left: sp.leaving.get(id) || null });
  await replaceVerified(
    full,
    bufOf(r.buf),
    async (back) => spacesKit.isSealed(back) && !spacesKit.isLegacyFile(back) && (await secretsCall('spFileHash', { wsId, buf: back, ctx })) === r.hash,
    { suffix: '.mgl2.tmp', crashTmp: 'file-upgrade-tmp', crashDone: 'file-upgrade-renamed' },
  );
}
/**
 * Entretien après un déverrouillage, en arrière-plan (le déverrouillage rend la main tout de suite, même
 * pour un grand espace) : éléments notés (sp.pending), éléments lus hors de leur place (upkeep.items),
 * quarantaine, puis chaque élément de l'espace (fichiers MGLSPC1 convertis, fichiers scellés par un autre
 * espace rescellés), et le balayage des dossiers orphelins. Chaque étape passe dans la file des
 * enregistrements (rien ne se croise) ; un verrouillage ou une restauration arrête la suite.
 * spaces.status().busy le dit.
 */
const upkeep = { want: new Set(), items: new Set(), job: null, halted: false };
function inSpaceChain(fn) {
  const run = spaceSaveChain.catch(() => {}).then(() => secretsOp(fn));
  spaceSaveChain = run;
  return run;
}
/**
 * Fermeture, verrouillage : l'entretien s'arrête après son pas en cours, puis on attend la file des
 * espaces, enregistrements déjà en file compris (ceux qui arrivent pendant l'attente aussi), au plus `ms`.
 * Rend true si elle est vide : la clé peut partir sans qu'aucun enregistrement n'échoue faute de clé.
 * Rend false à la borne : à l'appelant de dire ce qu'il fait (voir before-quit, lockNow, spaceOps.lock).
 */
async function drainSpaceChain(ms) {
  upkeep.halted = true;
  const end = Date.now() + ms;
  for (;;) {
    const cur = spaceSaveChain;
    const left = end - Date.now();
    let timer;
    const done = await Promise.race([cur.catch(() => {}).then(() => true), new Promise((r) => (timer = setTimeout(() => r(false), Math.max(0, left))))]);
    clearTimeout(timer);
    if (!done) return false;
    if (cur === spaceSaveChain) return true;
  }
}
const DRAIN_MS = (E2E && Number(process.env.MARGINALIA_E2E_DRAIN_MS)) || 30000;
function scheduleUpkeep(wsId) {
  if (wsId) {
    upkeep.want.add(wsId);
    upkeep.halted = false; // un espace vient d'être ouvert : l'entretien reprend
  }
  if (upkeep.job) return;
  upkeep.job = runUpkeep()
    .catch((e) => diag('espaces', 'entretien', e && e.message))
    .finally(() => {
      upkeep.job = null;
      if ((upkeep.want.size || upkeep.items.size) && spaceReadyAny() && !upkeep.halted) scheduleUpkeep();
    });
}
/** Base réécrite (liste des éléments notés) si elle a changé, jamais pendant une restauration. */
async function savePendingIfChanged(changed) {
  if (changed && sp.base != null && !backupBusy && !savesBlocked) await saveSpacesDb();
}
async function runUpkeep() {
  await new Promise((r) => setImmediate(r));
  const stop = () => !spaceReadyAny() || backupBusy || savesBlocked || upkeep.halted;
  const note = (what) => (e) => diag('espaces', what, e && (e.code || e.message));
  while (upkeep.want.size || upkeep.items.size) {
    if (stop()) {
      upkeep.want.clear();
      upkeep.items.clear();
      return;
    }
    await inSpaceChain(async () => savePendingIfChanged(await reconcilePending())).catch(note('éléments notés'));
    for (const id of [...upkeep.items]) {
      upkeep.items.delete(id);
      if (stop()) break;
      await inSpaceChain(() => reconcileItem(id)).catch(note('élément lu hors de sa place'));
    }
    await inSpaceChain(() => recoverQuarantined()).catch(note('quarantaine'));
    const wsId = [...upkeep.want][0];
    if (wsId === undefined) continue;
    upkeep.want.delete(wsId);
    for (const id of ownedBy(wsId)) {
      if (!spaceReady(wsId) || stop()) break;
      await inSpaceChain(async () => {
        if (sp.owners.get(id) === wsId && spaceReady(wsId) && !stop()) await reconcileItem(id);
      }).catch(note('entretien d’un élément'));
    }
  }
  // Dossiers orphelins en clair (une fois par session) : mis en quarantaine, scellés.
  if (!stop()) await inSpaceChain(() => sweepOrphans()).catch(note('dossiers orphelins'));
}
/**
 * Élément sans espace (écriture en clair demandée) : refusée si la capsule d'un espace chiffré, même
 * verrouillé, cite l'élément, ou si un de ses fichiers est encore scellé et ne pourrait pas lui-même sortir
 * en clair (règle de sortie, vérifiée par le processus des secrets : voir exitFile). Sinon le contenu écrit
 * (tiré d'un fichier scellé : texte, aperçu…) le serait en clair sans autorisation. Le message dit quoi
 * faire. Aucun fichier scellé et aucune clé chargée : élément commun (rien de scellé n'y entre).
 */
async function assertPlainWriteAllowed(id, fileName) {
  const target = libraryPath(id, fileName);
  const sealed = [];
  for (const f of await filesOf(id)) {
    const h = await headOf(f.full, 64).catch(() => null);
    if (h && h.length >= 8 && spacesKit.isSealed(Buffer.concat([h, Buffer.alloc(64)]))) sealed.push(f);
  }
  const refuse = (why) => itemError('MG_STILL_SEALED', `Ce document est encore chiffré${why} : il n’est pas écrit en clair. Rien n’est perdu.`);
  if (sp.skLoaded && secrets.cur && sp.blobs.size) {
    const { citing } = await citingOf([id]);
    const w = (citing[id] || [])[0];
    if (w) throw refuse(exitWhy('MG_CITED', w));
  }
  if (!sealed.length) return;
  sealed.sort((a, b) => (b.full === target) - (a.full === target)); // le fichier visé d'abord (message)
  if (!sp.skLoaded || !secrets.cur) throw refuse(' (il sort d’un espace chiffré) ; déverrouillez un espace chiffré pour finir sa sortie');
  for (const f of sealed) {
    let buf;
    try {
      buf = await ioRead(f.full);
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      throw refuse(` (fichier illisible pour l’instant : ${(e && e.code) || 'erreur'})`);
    }
    if (!spacesKit.isSealed(buf)) continue; // rendu lisible entre-temps
    const from = await sealOf(buf);
    if (from === QUARANTINE) throw quarantineError();
    if (!from) throw refuse(' avec une clé inconnue (fichier endommagé ?)');
    try {
      await exitFile(id, f.rel, buf, from, null, { check: true });
    } catch (e) {
      if (e && e.code === 'MG_SPACE_LOCKED') throw lockedFor(e.ws || from);
      throw refuse(exitWhy(e && e.code, (e && e.ws) || from));
    }
  }
}
/**
 * Fichier à écrire : `data` = octets (fichier commun) ou poignée d'un contenu déposé par le rendu dans le
 * processus des secrets (fichier d'un espace : scellé là-bas, ce processus ne reçoit que le chiffré).
 * Un élément que la capsule d'un espace ouvert cite n'est jamais écrit en clair, quoi que dise la liste
 * des propriétaires (en clair dans la base, donc modifiable, ou en retard après une panne) : il est rendu
 * à cet espace et le fichier est scellé.
 */
async function encodeFileFor(id, fileName, data) {
  let ws = sp.owners.get(id);
  if (!ws) {
    const citing = [...sp.unlocked].find((w) => (sp.cites.get(w) || EMPTY).has(id));
    if (citing) {
      sp.owners.set(id, citing);
      sp.pending.add(id);
      upkeep.items.add(id);
      ws = citing;
      diag('espaces', 'élément cité par une capsule, sans propriétaire : rendu à son espace');
    }
  }
  const h = handleOf(data);
  if (ws) {
    if (!spaceReady(ws)) throw lockedFor(ws);
    if (h) return secretsCall('spSealFile', { wsId: ws, h, ctx: fileCtx(id, fileName) });
    const copy = exactBytes(toBuffer(data));
    return secretsCallWiping('spSealFile', { wsId: ws, buf: copy, ctx: fileCtx(id, fileName) }, copy);
  }
  await assertPlainWriteAllowed(id, fileName);
  // Fichier commun : le contenu déposé (le fichier appartenait à un espace quand le rendu l'a envoyé) est repris.
  if (h) {
    const plain = bufOf(await secretsCall('spTake', { h }));
    const out = encodeOut(plain);
    if (out !== plain) plain.fill(0);
    return out;
  }
  return encodeOut(toBuffer(data));
}
/**
 * Fichier lu : octets (fichier commun, ou fichier en clair d'un élément noté), ou poignée de retrait
 * (fichier scellé : ouvert par le processus des secrets, que le rendu interroge directement).
 * Un fichier scellé se lit d'après son en-tête (l'espace dont il porte la marque), pas d'après la seule
 * liste des propriétaires : après une panne au milieu d'un déplacement, chaque fichier reste lisible.
 * Ouvert si cet espace est déverrouillé, ou si l'élément est à un espace ouvert (fichier pas encore
 * rescellé pour lui : MGLSPC2, lié à cette place). Sinon : le message dit quel espace déverrouiller. Fichier hors de sa place ou MGLSPC1 : remis à sa
 * place aussitôt après, en arrière-plan (voir reconcileItem).
 */
async function decodeFile(id, fileName, buf) {
  const owner = sp.owners.get(id);
  if (!spacesKit.isSealed(buf)) {
    // Fichier d'un espace chiffré trouvé en clair : accepté seulement si l'élément est noté (il change de place).
    if (owner && !sp.pending.has(id)) {
      if (!spaceReady(owner)) throw lockedFor(owner);
      const e = new Error('Fichier en clair là où un fichier de l’espace chiffré est attendu : refusé.');
      e.code = 'MG_PLAIN';
      throw e;
    }
    return { buf: decodeIn(buf) };
  }
  // Dossier en quarantaine (voir sweepOrphans) : rendu sur-le-champ s'il est cité par la base commune et
  // que la clé est là ; sinon, la raison est dite (pas « espace verrouillé » : il n'y a pas d'espace).
  if (!owner && (await readQuarantine()).has(id)) {
    if (sp.skLoaded && secrets.cur && commonFileIds().has(id)) {
      await inSpaceChain(() => recoverQuarantined());
      const again = await fsp.readFile(libraryPath(id, fileName));
      if (!spacesKit.isSealed(again)) return { buf: decodeIn(again) };
    }
    throw quarantineError();
  }
  if (!sp.skLoaded || !secrets.cur) {
    throw owner ? lockedFor(owner) : new SpaceLockedError('Ce fichier est encore chiffré (son document sort d’un espace chiffré) : déverrouillez un espace chiffré, le message dira lequel s’il en faut un autre.');
  }
  const from = await sealOf(buf);
  if (from === QUARANTINE) throw quarantineError();
  if (!from) {
    if (owner && !spaceReady(owner)) throw lockedFor(owner);
    throw itemError('MG_BADKEY', 'Fichier d’espace chiffré illisible (fichier endommagé, ou chiffré avec une autre clé).');
  }
  // Lu si l'espace dont il porte la marque est ouvert ; ou, fichier MGLSPC2 (lié à sa place : contenu de
  // cet élément), si l'élément est à un espace ouvert vers lequel la règle de sortie le laisse passer
  // (déplacement pas terminé ; voir exitFile). Un MGLSPC1 (rien ne le lie à sa place) seulement si la
  // capsule de son espace cite l'élément, ou s'il vient d'en sortir dans cette session.
  const legacy = spacesKit.isLegacyFile(buf);
  // Espace verrouillé : sa liste de citations se lit tout de même (processus des secrets) ; capsule illisible :
  // on ne conclut pas (le message « verrouillé » suit).
  const citesHere = async () => {
    if (sp.unlocked.has(from)) return (sp.cites.get(from) || EMPTY).has(id);
    const c = await citingOf([id]).catch(() => null);
    return !c || (c.bad || []).includes(from) || ((c.citing && c.citing[id]) || []).includes(from);
  };
  if (legacy && sp.leaving.get(id) !== from && !(await citesHere())) {
    const name = spaceName(from);
    throw itemError(
      'MG_V1_FOREIGN',
      `Ancien fichier chiffré (format d’avant la 3.63) ${name ? `de l’espace « ${name} »` : 'd’un espace chiffré'}, qui ne cite pas ce document : il n’est pas lu. S’il a bien été rangé dans cet espace (version précédente de Marginalia), remettez-le dans cet espace : il y sera relu.`,
    );
  }
  const open =
    sp.unlocked.has(from) ||
    (owner && owner !== from && spaceReady(owner) && !legacy && (await exitFile(id, fileName, buf, from, owner, { check: true }).then(() => true, () => false)));
  if (!open) throw lockedFor(from);
  const r = await secretsCall('spOpenFile', { wsId: from, buf, ctx: fileCtx(id, fileName) });
  if (from !== (owner || null) || spacesKit.isLegacyFile(buf)) {
    upkeep.items.add(id);
    scheduleUpkeep();
  }
  return { ref: revealRef(r.rh) };
}
/** Un fichier d'un espace verrouillé ne se lit, ne s'écrit ni ne se supprime. */
function assertFileReachable(id) {
  const ws = sp.owners.get(id);
  if (ws && !spaceReady(ws)) throw new SpaceLockedError();
}
/**
 * Enregistrement : `extra.spaces` = poignées des capsules en clair (déposées par le rendu dans le
 * processus des secrets) des espaces déverrouillés qui ont changé, `extra.drop` = espaces qui ne sont
 * plus chiffrés. Ordre : places voulues des éléments mises à jour (sp.owners, sp.pending), base écrite
 * (capsules comprises), puis les fichiers suivent (reconcilePending) ; une coupure ou une panne laisse
 * des éléments notés, leurs fichiers lisibles là où ils sont, et la suite reprend au prochain
 * enregistrement ou déverrouillage. Retrait du chiffrement : fichiers d'abord (voir dropSpaceFiles).
 * Un enregistrement à la fois : deux ne se croisent pas.
 */
let spaceSaveChain = Promise.resolve();
function saveWithSpaces(json, meta, extra) {
  const run = spaceSaveChain.catch(() => {}).then(() => secretsOp(() => saveWithSpacesNow(json, meta, extra)));
  spaceSaveChain = run;
  return run;
}
async function saveWithSpacesNow(json, meta, extra) {
  const spaces = extra && typeof extra === 'object' && extra.spaces && typeof extra.spaces === 'object' ? extra.spaces : {};
  const drop = extra && typeof extra === 'object' && Array.isArray(extra.drop) ? extra.drop.filter(spacesKit.isSpaceId) : [];
  const active = !!sp.ks || sp.blobs.size > 0 || Object.keys(spaces).length > 0 || drop.length > 0;
  if (!active) {
    sp.base = json;
    sp.meta = meta;
    await queueSave(json, meta);
    return undefined;
  }
  // La base commune est relue : jamais un texte invalide sur le disque (il ferait retomber sur une
  // ancienne copie, capsules comprises), et les éléments qu'elle contient ne peuvent pas être réclamés
  // par une capsule.
  let main;
  try {
    main = JSON.parse(json);
  } catch {
    throw new Error('Base invalide');
  }
  if (!isDbObject(main)) throw new Error('Base invalide');
  const inMain = new Set();
  for (const k of CAPSULE_LISTS) for (const x of Array.isArray(main[k]) ? main[k] : []) if (x && typeof x.id === 'string') inMain.add(`${k}:${x.id}`);
  if (main.maps && typeof main.maps === 'object') for (const k of Object.keys(main.maps)) inMain.add(`maps:${k}`);
  const fileInMain = (id) => inMain.has(`books:${id}`) || inMain.has(`drafts:${id}`);

  // 1. Capsules reçues : scellées par le processus des secrets, qui n'en rend que le chiffré, l'empreinte
  // et les identifiants cités (jamais le contenu).
  const got = new Map(); // wsId → { hash, blob, ids, now }
  for (const [wsId, ref] of Object.entries(spaces)) {
    const h = handleOf(ref);
    if (!spacesKit.isSpaceId(wsId) || !h) throw new Error('Espace invalide');
    if (!spaceReady(wsId)) throw new SpaceLockedError();
    const gen = (sp.gens.get(wsId) || 0) + 1;
    // Les sorties notées suivent la capsule (élaguées ensuite, voir flushReleased).
    const r = await secretsCall('spSealCapsule', { wsId, h, gen, flags: capFlags(wsId), released: sp.released.get(wsId) || {} });
    if (sp.hashes.get(wsId) === r.hash && sp.blobs.has(wsId)) continue;
    const cites = new Set(r.fileIds.filter((id) => spacesKit.isSpaceId(id)));
    const now = new Set([...cites].filter((id) => !fileInMain(id)));
    got.set(wsId, { hash: r.hash, blob: r.blob, gen, ids: new Set(r.ids), now, cites });
  }
  for (const wsId of drop) if ((sp.blobs.has(wsId) || ownedBy(wsId).length) && !spaceReady(wsId)) throw new SpaceLockedError();
  // Retrait du chiffrement : chaque fichier de l'espace est rendu lisible AVANT que rien d'autre ne change
  // (voir dropSpaceFiles) ; un seul qui résiste, et ce retrait échoue, l'espace restant chiffré.
  for (const wsId of drop) await dropSpaceFiles(wsId);

  // 2. Places voulues. Ce qui quitte un espace va dans un autre espace reçu qui le cite, sinon redevient
  // commun ; les fichiers suivent une fois la base écrite (étape 4).
  // `from` : espace quitté à l'instant (noté pour cette session : un ancien fichier MGLSPC1 de l'élément
  // peut encore le suivre, voir exitRule).
  const moveTo = (id, ws, from) => {
    sp.owners.set(id, ws);
    sp.pending.add(id);
    sp.leaving.set(id, from);
    forgetRelease(id);
  };
  const left = new Map(); // espace quitté (ouvert) → éléments : leurs fichiers seront notés dans sa capsule
  const leave = (id, ws) => {
    sp.owners.delete(id);
    sp.pending.add(id);
    sp.leaving.set(id, ws);
    left.set(ws, [...(left.get(ws) || []), id]);
  };
  for (const [wsId, g] of got) {
    for (const id of ownedBy(wsId)) {
      if (g.now.has(id)) continue;
      const next = [...got].find(([w, o]) => w !== wsId && o.now.has(id));
      if (next) moveTo(id, next[0], wsId);
      // Élément nouveau que rien ne cite encore (la base envoyée précède son arrivée dans le store) :
      // il reste à l'espace, scellé, jusqu'à l'enregistrement qui le montre.
      else if (sp.fresh.has(id) && !fileInMain(id)) continue;
      else leave(id, wsId);
    }
  }
  // Éléments nouveaux scellés dès leur première écriture (storeFile { space }) : cités par la capsule de
  // leur espace, ils y sont adoptés ; rangés ailleurs (base commune, autre espace), ils le quittent, même
  // si la capsule de leur espace n'a pas changé ; cités nulle part encore, ils attendent, scellés.
  // Rangés dans la base commune alors que leur espace est verrouillé : ils y restent, scellés, jusqu'à
  // l'enregistrement qui suit son prochain déverrouillage (une sortie se note dans la capsule de l'espace,
  // ouvert). Après un redémarrage, l'élément n'est plus « nouveau » : il reste scellé (voir reportBlocked).
  for (const id of [...sp.fresh]) {
    const ws = sp.owners.get(id);
    if (!ws || (got.has(ws) && got.get(ws).now.has(id))) {
      sp.fresh.delete(id);
      continue;
    }
    if (!sp.skLoaded) continue;
    const next = [...got].find(([w, o]) => w !== ws && o.now.has(id));
    if (next) {
      moveTo(id, next[0], ws);
      sp.fresh.delete(id);
    } else if (fileInMain(id) && spaceReady(ws)) {
      leave(id, ws);
      sp.fresh.delete(id);
    }
  }
  // 3. Ce qui entre dans un espace.
  const entered = new Set();
  const enteredFiles = new Set(); // fichiers communs jusqu'ici (peut-être aussi dans une copie de côté)
  for (const [wsId, g] of got) {
    for (const id of g.now) {
      const cur = sp.owners.get(id);
      if (cur === wsId) continue;
      // Déjà à un autre espace qui le garde (verrouillé, ou capsule inchangée) : il y reste.
      if (cur) continue;
      sp.owners.set(id, wsId);
      sp.pending.add(id);
      sp.leaving.delete(id);
      forgetRelease(id);
      enteredFiles.add(id);
    }
    sp.blobs.set(wsId, g.blob);
    sp.hashes.set(wsId, g.hash);
    sp.gens.set(wsId, g.gen);
    sp.cites.set(wsId, g.cites);
    const known = sp.ids.get(wsId) || new Set();
    for (const k of g.ids) if (!known.has(k) && !inMain.has(k)) entered.add(k);
    sp.ids.set(wsId, g.ids);
  }
  const dropped = [];
  for (const wsId of drop) {
    if (!sp.blobs.has(wsId) && !ownedBy(wsId).length) continue;
    // Fichiers déjà tous rendus lisibles (dropSpaceFiles, qui refuse le retrait si un autre espace
    // chiffré cite un de ces éléments) : les éléments sont communs.
    for (const id of ownedBy(wsId)) {
      sp.owners.delete(id);
      settled(id);
    }
    sp.blobs.delete(wsId);
    sp.hashes.delete(wsId);
    sp.ids.delete(wsId);
    sp.cites.delete(wsId);
    sp.gens.delete(wsId);
    sp.v2.delete(wsId);
    sp.released.delete(wsId);
    sp.releasedDirty.delete(wsId);
    sp.unlocked.delete(wsId);
    dropped.push(wsId);
  }
  // Sorties décidées à l'instant : chaque fichier scellé par l'espace quitté est noté dans sa capsule
  // (rescellée avant l'écriture de la base) ; seule cette note permettra de le rendre lisible.
  for (const [ws, ids] of left) await recordReleases(ws, ids);
  const resealed = await flushReleased();
  sp.base = json;
  sp.meta = meta;
  await queueSave(composeDb(json), meta);
  // Base écrite (capsules comprises) : le repère suit, jamais avant.
  if (got.size || dropped.length || resealed.length) await updateAnchor([...new Set([...got.keys(), ...resealed])], dropped);
  // 4. Les fichiers suivent leur élément. Une panne au milieu laisse l'élément noté (dans la base écrite
  // ci-dessus), ses fichiers lisibles là où ils sont ; la suite est reprise ensuite.
  if (await reconcilePending()) await saveSpacesDb();
  // Après l'écriture de la base (et sa copie .bak, faite juste avant) : dans la file d'écriture, pour ne
  // pas croiser une autre écriture de la base.
  if (entered.size || enteredFiles.size) await inSaveChain(() => scrubBackups(entered, enteredFiles));
  // Dossiers en quarantaine que la base commune cite désormais (sauvegarde ou corbeille restaurée) :
  // rendus, la clé étant là.
  if (sp.skLoaded && secrets.cur) {
    const q = await readQuarantine();
    if (q.size) {
      const cited = commonFileIds();
      if ([...q].some((id) => cited.has(id))) await recoverQuarantined().catch((e) => diag('espaces', 'quarantaine', e && e.message));
    }
  }
  if (!sp.unlocked.size) releaseSk();
  return undefined;
}
/** Réécrit la base après un changement de clés (mot de passe, clé de secours, Touch ID). */
async function saveSpaceKeys() {
  if (sp.base == null) throw new Error('Base non chargée');
  await queueSave(composeDb(sp.base), sp.meta);
  // Après l'écriture (et la copie .bak, faite juste avant, qui porte encore les anciennes clés).
  await inSaveChain(refreshBackupKeys);
}
function spaceWait() {
  return Math.max(0, sp.nextTryAt - Date.now());
}
/**
 * Opération du processus des secrets qui exige le mot de passe (ou la clé de secours) déposé sous la
 * poignée `h` : `op` rend { ok } (faux : mauvais secret). Délai croissant après trois échecs, et UN essai
 * à la fois : des appels lancés ensemble attendaient tous le même délai une seule fois.
 */
let spaceTry = Promise.resolve();
let spaceTryQueue = 0;
function spaceSecret(secret, op = 'spVerify', extra = {}) {
  if (spaceTryQueue >= 2) return Promise.resolve(null); // essais en rafale : refusés sans être évalués
  spaceTryQueue++;
  const run = spaceTry
    .catch(() => {})
    .then(async () => {
      if (!sp.ks) return null;
      const wait = spaceWait();
      if (wait) await sleep(wait);
      const h = handleOf(secret);
      let r = null;
      if (h) {
        try {
          r = await secretsCall(op, { h, ks: sp.ks, ...extra });
        } catch (e) {
          diag('espaces', 'essai', e && e.message);
        }
      }
      if (!r || !r.ok) {
        sp.failures++;
        if (sp.failures >= 3) sp.nextTryAt = Date.now() + Math.min(30000, 1000 * 2 ** (sp.failures - 3));
        diag('espaces', 'déverrouillage refusé', { essais: sp.failures });
        return null;
      }
      sp.failures = 0;
      sp.nextTryAt = 0;
      return r;
    })
    .finally(() => {
      spaceTryQueue--;
    });
  spaceTry = run;
  return run;
}
const badSecret = () => ({ ok: false, error: 'Mot de passe incorrect.', waitMs: spaceWait() });
/** Nouveau mot de passe déposé : vérifié (longueur) dans le processus des secrets ; message d'erreur ou null. */
async function newPasswordError(ref) {
  const h = handleOf(ref);
  if (!h) return `Le mot de passe doit compter au moins ${vault.PASSWORD_MIN} caractères.`;
  const r = await secretsCall('checkNew', { h });
  return r.ok ? null : r.error;
}
const spacesStatus = () => ({
  configured: !!sp.ks,
  keysLost: sp.keysLost,
  encrypted: [...sp.blobs.keys()],
  unlocked: [...sp.unlocked],
  touchId: { available: touchIdAvailable() && systemStore(false).ok, enabled: !!(sp.ks && sp.ks.system) },
  waitMs: spaceWait(),
});
/**
 * Contenu d'un espace (clé maîtresse déjà dans le processus des secrets) : la capsule est ouverte là-bas,
 * le rendu la retire directement (poignée) ; ce processus-ci n'en reçoit que l'empreinte et les
 * identifiants cités, pour tenir la liste des fichiers de l'espace.
 */
async function openSpaceContent(wsId) {
  if (!sp.blobs.has(wsId)) {
    // Un espace chiffré a toujours une capsule : absente, elle a été retirée de la base. Ouvrir un
    // espace « vide » ferait croire que tout va bien, puis écrirait du vide par-dessus.
    if (!sp.unlocked.size) releaseSk();
    return fail('Le contenu chiffré de cet espace est absent de la base. Restaurez une sauvegarde.');
  }
  let c;
  try {
    c = await secretsCall('spOpenCapsule', { wsId, blob: sp.blobs.get(wsId) });
  } catch (e) {
    if (!sp.unlocked.size) releaseSk();
    diag('espaces', 'capsule illisible', e && e.message);
    return fail('Le contenu de cet espace est illisible (base endommagée ou autre clé).');
  }
  const capsule = revealRef(c.rh);
  sp.hashes.set(wsId, c.hash);
  sp.ids.set(wsId, new Set(c.ids));
  sp.unlocked.add(wsId);
  // Génération de la capsule comparée au repère (hors de la base) : une capsule plus ancienne que la
  // dernière écrite a été remise à sa place. Dans ce cas (ou repère invalide, ou repère absent alors que la
  // capsule note des sorties), les sorties qu'elle note sont ANNULÉES avant tout effet : une copie ancienne
  // ne peut pas faire rendre lisible ce que la personne a remis dans l'espace depuis. Ces documents restent
  // scellés, lisibles avec l'espace ; l'avertissement le dit. Seule une nouvelle sortie les rendra communs.
  let warning = null;
  let gen = c.gen;
  const mark = (await readAnchor()).get(wsId);
  const notedIn = spacesKit.cleanReleased(c.released || {});
  const hasNotes = Object.keys(notedIn).length > 0;
  let anchorOk = false;
  let suspect = false;
  if (mark) {
    const [mac] = await secretsCall('spGenMac', { pairs: [[wsId, mark.n]] }).catch(() => [null]);
    if (!macEq(mac, mark.mac)) {
      warning = 'Impossible de vérifier que le contenu de cet espace est le plus récent : son repère de version a été modifié.';
      diag('espaces', 'repère de génération invalide');
      suspect = true;
    } else if (mark.n > c.gen && c.legacy) {
      // Capsule sans génération : réécrite par une version précédente de Marginalia (qui ne la garde
      // pas), ou copie d'avant la 3.63 remise en place. Les deux se ressemblent : on le dit, sans trancher.
      warning =
        'Le contenu de cet espace a été enregistré par une version précédente de Marginalia, ou une copie plus ancienne de la base a été remise en place : ' +
        'impossible de vérifier qu’il est le plus récent. Si vous n’avez pas utilisé une version précédente, restaurez une sauvegarde récente.';
      diag('espaces', 'capsule sans génération, repère présent', { repere: mark.n });
      gen = mark.n;
      suspect = true;
    } else if (mark.n > c.gen) {
      warning =
        'Le contenu de cet espace est plus ancien que la dernière version enregistrée sur cet ordinateur (une copie plus ancienne de la base a été remise en place). ' +
        'Si vous ne l’avez pas fait vous-même, restaurez une sauvegarde récente.';
      diag('espaces', 'capsule plus ancienne que le repère', { capsule: c.gen, repere: mark.n });
      gen = mark.n;
      suspect = true;
    } else anchorOk = mark.n === c.gen;
  } else if (!c.legacy && (hasNotes || Object.values(await capsuleStates().catch(() => ({}))).some((s) => s && s.gen > 0))) {
    // (Capsule sans génération et sans entrée au repère : écrite par la 3.62, qui n'écrit ni l'une ni
    // l'autre ; état attendu au premier déverrouillage après la mise à jour, même si un autre espace a déjà
    // reçu sa génération. Elle est rescellée avec une génération ci-dessous, et le repère suit.)
    // Repère absent (jamais écrit, mis de côté par une restauration, ou supprimé) alors que la base a des
    // capsules à génération : rien ne dit que cette capsule est la dernière ; on ne s'en sert pas pour
    // rendre quoi que ce soit lisible (même règle dans le processus des secrets, voir suspectOf).
    warning =
      'Impossible de vérifier que le contenu de cet espace est le plus récent : son repère de version est absent ' +
      '(enregistrement interrompu par un arrêt ou une panne juste après le premier chiffrement d’un espace, restauration d’une sauvegarde, ou dossier des données modifié). ' +
      'Il est recréé maintenant ; si vous n’avez rien restauré et qu’aucun arrêt n’a eu lieu, vérifiez vos documents.';
    diag('espaces', 'repère absent', { notes: hasNotes });
    suspect = true;
  }
  if (suspect && hasNotes) {
    warning +=
      ' Par précaution, les documents qui étaient en train de sortir de cet espace restent chiffrés : ils sont lisibles quand l’espace est déverrouillé ; pour les rendre communs, remettez-les dans l’espace, puis retirez-les de nouveau.';
  }
  sp.gens.set(wsId, gen);
  if (c.flags & spacesKit.FILES_V2) sp.v2.add(wsId);
  else sp.v2.delete(wsId);
  // Places voulues refaites d'après la capsule (authentifiée) : la liste de la base est en clair, donc
  // modifiable. Un élément que la capsule cite est à l'espace (sauf s'il est noté à un autre espace
  // chiffré) ; un élément noté à l'espace que la capsule ne cite pas n'y est plus (sauf élément nouveau de
  // cette session, que l'enregistrement suivant range) : ses fichiers restent scellés, jamais rendus
  // lisibles pour autant (seule une sortie notée dans la capsule le permet), lisibles avec cet espace.
  // Les fichiers suivent en arrière-plan (voir scheduleUpkeep).
  const cited = new Set(c.fileIds.filter(spacesKit.isSpaceId));
  sp.cites.set(wsId, cited);
  const common = commonFileIds();
  for (const id of ownedBy(wsId)) {
    if (cited.has(id) || sp.fresh.has(id)) continue;
    sp.owners.delete(id);
    // Rangé dans la base commune : noté, pour que la personne sache qu'il reste chiffré (voir
    // reportBlocked) ; la note ne peut que le laisser scellé, jamais le rendre lisible.
    if (common.has(id)) sp.pending.add(id);
  }
  // Noté (base commune, en clair) à un autre espace chiffré : gardé là seulement si la capsule de cet
  // espace le cite aussi (déplacé vers lui) ; sinon la note est fausse ou périmée, il est à celui-ci.
  const elsewhereNoted = [...cited].filter((id) => { const cur = sp.owners.get(id); return cur && cur !== wsId; });
  const citedBy = elsewhereNoted.length ? await citingOf(elsewhereNoted).then((r) => r.citing, () => null) : {};
  for (const id of cited) {
    const cur = sp.owners.get(id);
    if (cur === wsId) continue;
    if (cur && sp.blobs.has(cur) && (!citedBy || (citedBy[id] || []).includes(cur))) continue;
    sp.owners.set(id, wsId);
    sp.pending.add(id);
    sp.leaving.delete(id);
    forgetRelease(id);
  }
  sp.released.set(wsId, suspect ? {} : notedIn);
  const keep = keptReleased(wsId);
  sp.released.set(wsId, keep);
  sp.releasedDirty.delete(wsId);
  // Capsule rescellée telle quelle (même contenu), avec une génération au-dessus du repère, si elle est
  // à l'ancien format (sans génération), plus ancienne que le repère (l'avertissement n'est donné
  // qu'une fois), ou si des sorties notées sont annulées ou ne valent plus.
  let resealed = false;
  const notesChanged = JSON.stringify(keep) !== JSON.stringify(notedIn);
  if ((c.legacy || gen > c.gen || capFlags(wsId) !== (c.flags & spacesKit.FILES_V2) || notesChanged) && sp.base != null) {
    try {
      const flags = capFlags(wsId);
      const r = await secretsCall('spResealCapsule', { wsId, blob: sp.blobs.get(wsId), gen: gen + 1, flags, released: keep });
      if (r.hash !== c.hash) throw new Error('empreinte différente');
      sp.blobs.set(wsId, r.blob);
      sp.gens.set(wsId, gen + 1);
      resealed = true;
      crashPoint('capsule-reseal');
    } catch (e) {
      diag('espaces', 'capsule non rescellée', e && e.message);
    }
  }
  // Autres espaces ouverts dont une sortie notée ne vaut plus (élément cité ici) : rescellés aussi.
  const others = await flushReleased();
  let saved = false;
  if (sp.base != null) {
    try {
      await queueSave(composeDb(sp.base), sp.meta);
      saved = true;
    } catch (e) {
      diag('espaces', 'enregistrement', e && e.message);
    }
  }
  // Repère absent, invalide ou en retard : rétabli d'après la capsule écrite (jamais avant la base).
  if (resealed) crashPoint('capsule-anchor');
  if (saved && (resealed || !anchorOk || others.length)) await updateAnchor(resealed || !anchorOk ? [wsId, ...others] : others);
  if (warning) notify(warning, 'error');
  scheduleUpkeep(wsId);
  // Éléments de cette capsule qu'un AUTRE espace chiffré cite (verrouillé compris), d'après les capsules
  // authentifiées : l'interface les garde dans cet espace (épingles, voir SpaceSticky, src/lib/spaces.ts).
  // Capsule illisible ou invérifiable : supposée citer tout ce que contient celle-ci (`unsure`, dit à
  // l'ouverture). Impossible de le savoir (erreur) : tout est épinglé à un pseudo-espace inconnu.
  const alsoIn = {};
  let unsure = {};
  const ids = [...new Set([...c.fileIds, ...(c.ranged || [])])].filter(spacesKit.isSpaceId);
  try {
    unsure = await unsureCapsules(wsId);
    const { citing } = ids.length ? await citingOf(ids) : { citing: {} };
    for (const id of ids) {
      const ws = [...new Set([...(citing[id] || []), ...Object.keys(unsure)])].filter((w) => w !== wsId);
      if (ws.length) alsoIn[id] = ws;
    }
  } catch (e) {
    diag('espaces', 'citations des autres espaces', e && e.message);
    unsure = { '?': 'illisible' };
    for (const id of ids) alsoIn[id] = ['?'];
  }
  // Partages gardés par les AUTRES capsules (lisibles, non suspectes) : l'interface les honore pour les
  // éléments que celle-ci contient aussi (voir SpaceSticky.shareItems). Erreur : aucun (rien ne sort).
  let shares = [];
  try {
    shares = await secretsCall('spShares', { except: wsId, anchors: await anchorsObj() });
  } catch (e) {
    diag('espaces', 'partages des autres espaces', e && e.message);
  }
  const out = { ok: true, capsule, alsoIn };
  if (Array.isArray(shares) && shares.length) out.shares = shares;
  if (Object.keys(unsure).length) out.unsure = unsure;
  if (warning) out.warning = warning;
  return out;
}
/** Itinéraire où le rendu neuf reprend (identifiants seulement), après un verrouillage. */
function routeParam(route) {
  if (!route || typeof route !== 'object' || Array.isArray(route) || typeof route.name !== 'string') return null;
  try {
    const j = JSON.stringify(route);
    return j.length <= 2000 ? j : null;
  } catch {
    return null;
  }
}
/**
 * Après le verrouillage d'un espace : le rendu, qui a tenu son contenu (et peut-être le mot de passe
 * saisi), est remplacé par un processus neuf, une fois la réponse partie.
 */
function renewAfterLock(event, why, route) {
  const win = (event && BrowserWindow.fromWebContents(event.sender)) || mainWindow;
  if (!win || win.isDestroyed()) return;
  sp.carryOver = sp.unlocked.size > 0;
  setTimeout(() => {
    freshRenderer(win, why, { route: routeParam(route) }).catch((e) => diag('fenetre', 'remplacement du rendu', e && e.message));
  }, 30);
}
/**
 * Verrouillage demandé par l'interface (à la main, ou automatique) : elle a déjà enregistré ce qu'elle
 * tenait et attendu la fin de cet enregistrement. Reste dans la file : un pas d'entretien (arrêté après
 * lui) ou un enregistrement d'un autre espace. Borne atteinte (pas d'entretien bloqué sur un disque lent) :
 * le verrouillage se fait quand même ; le pas d'entretien interrompu ne laisse que l'original ou sa copie
 * vérifiée (voir replaceVerified), et un enregistrement qui échouerait faute de clé est refusé au rendu,
 * qui garde ses modifications et le dit (jamais en silence).
 */
async function lockDrain() {
  if (!(await drainSpaceChain(DRAIN_MS))) diag('espaces', 'verrouillage : file des espaces pas vide à la borne, verrouillage quand même');
}
const spaceOps = {
  async status() {
    const q = (await readQuarantine()).size;
    const st = spacesStatus();
    // Quarantaine sans clés : comme des espaces dont les clés manquent (un nouveau mot de passe la rendrait illisible).
    return { ...st, keysLost: st.keysLost || (!sp.ks && q > 0), quarantine: q, busy: !!upkeep.job };
  },
  /**
   * Affichage seulement (marque « Élément chiffré », src/features/spaces/LockedRef.tsx) : pour chaque
   * identifiant demandé (livre, écrit cité par un élément commun et absent de l'interface), l'espace
   * chiffré VERROUILLÉ auquel la base attribue ses fichiers (spaceOwners). Rien que db.json ne dise déjà en
   * clair, et cette liste n'est pas authentifiée : un indice pour choisir quelle fenêtre de
   * déverrouillage proposer, jamais une décision (rien n'est écrit, rien n'entre ni ne sort d'un espace).
   */
  async heldBy({ ids }) {
    const out = {};
    if (!Array.isArray(ids)) return out;
    for (const id of ids.slice(0, 2000)) {
      if (!spacesKit.isSpaceId(id)) continue;
      const ws = sp.owners.get(id);
      if (ws && sp.blobs.has(ws) && !sp.unlocked.has(ws)) out[id] = ws;
    }
    return out;
  },
  /**
   * Dossiers en quarantaine cités par la base commune ou par un espace ouvert : rendus lisibles
   * (mot de passe demandé si la clé n'est pas en mémoire). Rend le nombre de fichiers rendus et de
   * dossiers qui restent (cités nulle part).
   */
  async recover({ secret }) {
    if (!sp.ks) return fail('Aucun espace chiffré sur cet ordinateur.');
    if (!sp.skLoaded || !secrets.cur) {
      if (!(await spaceSecret(secret, 'spUnlock'))) return badSecret();
      sp.skLoaded = true;
    }
    try {
      const r = await inSpaceChain(() => recoverQuarantined());
      return { ok: true, recovered: r.recovered, left: r.left };
    } finally {
      if (!sp.unlocked.size) releaseSk();
    }
  },
  /**
   * Clés des espaces chiffrés introuvables (absentes de la base : aucun mot de passe ni clé de secours ne
   * peut plus rien ouvrir, seule une sauvegarde qui les contient le pourrait) : la quarantaine ne pourra
   * plus être relue, et elle empêche de choisir un nouveau mot de passe. Issue choisie, jamais
   * automatique : les dossiers sont DÉPLACÉS, pas supprimés, dans un dossier daté (dont le chemin est rendu
   * et dit à la personne). quarantaine.json (en clair) ne suffit pas : seul un dossier dont TOUS les fichiers
   * portent la marque de la quarantaine (notée à sa mise en quarantaine ; sans clé, la marque publique de
   * l'en-tête est tout ce qui se vérifie) et que rien ne cite (base, copies de secours) est déplacé ; les
   * autres restent où ils sont, et dans la liste.
   */
  async setAsideQuarantine({ understood }) {
    if (understood !== true) return fail('Confirmation requise.');
    if (sp.ks) return fail('Les clés des espaces chiffrés sont présentes : la quarantaine se relit avec leur mot de passe ou leur clé de secours (« Rendre lisibles »).');
    return inSpaceChain(async () => {
      const q = await readQuarantineFile();
      if (!q.ids.size) return { ok: true, moved: 0, dir: null };
      const texts = await citingTexts();
      if (!texts) return fail('Une copie de la base est illisible pour l’instant : rien n’a été déplacé ; réessayez.');
      // Marque des fichiers de chaque dossier : un seul en-tête scellé MGLSPC2 partout, sinon null.
      const markOf = async (id) => {
        const files = await zipkit.listFiles(path.join(libraryRoot(), id)).catch(() => null);
        if (!files || !files.length) return null;
        let m = null;
        for (const f of files) {
          const h = await headOf(f.full, 64).catch(() => null);
          if (!h || h.length < 16 || !isV2(Buffer.concat([h, Buffer.alloc(64)]))) return null;
          const hm = h.subarray(8, 16).toString('hex');
          if (m && hm !== m) return null;
          m = hm;
        }
        return m;
      };
      const marks = new Map();
      for (const id of q.ids) marks.set(id, await markOf(id));
      // Ancienne liste sans marque notée : la même marque dans tous les dossiers listés, ou rien.
      const want = q.mark || (new Set(marks.values()).size === 1 ? [...marks.values()][0] : null);
      const ok = [...q.ids].filter((id) => want && marks.get(id) === want && !texts.some((t) => t.includes(id)));
      const kept = new Set([...q.ids].filter((id) => !ok.includes(id)));
      if (kept.size) diag('espaces', 'quarantaine : dossiers laissés (cités, ou sans la marque de la quarantaine)', { dossiers: kept.size });
      if (!ok.length) return fail('Aucun dossier déplacé : ceux de la liste sont cités par la base, ou leurs fichiers ne portent pas la marque de la quarantaine.');
      const dir = path.join(userData(), `quarantaine-mise-de-cote-${stamp()}`);
      await fsp.mkdir(dir, { recursive: true });
      const left = new Set(kept);
      let moved = 0;
      for (const id of ok) {
        const from = path.join(libraryRoot(), id);
        try {
          await fsp.rename(from, path.join(dir, id));
          moved++;
        } catch (e) {
          left.add(id);
          diag('espaces', 'quarantaine : dossier non déplacé', e && (e.code || e.message));
        }
      }
      await writeAtomic(path.join(dir, 'quarantaine.json'), Buffer.from(JSON.stringify({ v: 1, ids: ok.filter((id) => !left.has(id)).sort(), ...(want ? { mark: want } : {}) }), 'utf8'));
      await writeQuarantine(left);
      diag('espaces', 'quarantaine mise de côté', { dossiers: moved, restants: left.size });
      if (!left.size) return { ok: true, moved, dir };
      return { ok: false, error: `${left.size} dossier(s) laissé(s) en place (cités par la base, sans la marque de la quarantaine, ou impossibles à déplacer).`, dir, moved };
    });
  },
  /** Premier espace chiffré : choix du mot de passe commun ; la clé de secours est rendue une seule fois. */
  async setup({ password }) {
    if (sp.ks) return fail('Les espaces chiffrés ont déjà un mot de passe.');
    if (sp.keysLost || sp.blobs.size || sp.owners.size || (await readQuarantine()).size)
      return fail('Des espaces chiffrés existent mais leurs clés sont introuvables. Restaurez une sauvegarde : choisir un nouveau mot de passe rendrait leur contenu définitivement illisible.');
    const h = handleOf(password);
    if (!h) return fail(`Le mot de passe doit compter au moins ${vault.PASSWORD_MIN} caractères.`);
    const made = await secretsCall('spSetup', { h });
    if (!made.ok) return fail(made.error);
    sp.ks = made.ks;
    sp.skLoaded = true;
    await saveSpaceKeys();
    // Nouvelle clé maîtresse : un repère laissé par une autre clé ne vaut plus rien.
    await fsp.rm(anchorFile(), { force: true }).catch(() => {});
    diag('espaces', 'mot de passe créé');
    return { ok: true, recoveryKey: revealRef(made.rh) };
  },
  /** Déverrouille un espace (mot de passe, clé de secours ou Touch ID) ; le rendu retire sa capsule en clair. */
  async unlock({ wsId, secret, touchId }) {
    if (!spacesKit.isSpaceId(wsId)) return fail('Espace inconnu.');
    if (!sp.ks) return fail('Aucun espace chiffré sur cet ordinateur.');
    if (touchId) {
      if (!sp.ks.system || !touchIdAvailable()) return fail('Touch ID n’est pas activé pour les espaces chiffrés.');
      // Touch ID : la clé est rendue par le trousseau du système, que seul ce processus atteint ; elle ne
      // fait qu'y passer (effacée aussitôt confiée au processus des secrets).
      let sk = null;
      try {
        if (!FAKE_TOUCH) await systemPreferences.promptTouchID('déverrouiller un espace de Marginalia');
        sk = systemUnwrap(sp.ks.system);
        if (!sk || sk.length !== 32 || vault.keyId(sk) !== sp.ks.keyId) {
          vault.wipe(sk);
          sk = null;
        }
      } catch (e) {
        return fail('Touch ID n’a pas abouti : saisissez le mot de passe.');
      }
      if (!sk) return fail('Touch ID ne rend plus la clé : saisissez le mot de passe.');
      try {
        const copy = exactBytes(sk);
        await secretsCallWiping('spAdopt', { sk: copy }, copy, { spawn: true });
      } finally {
        vault.wipe(sk);
      }
    } else if (!(await spaceSecret(secret, 'spUnlock'))) return badSecret();
    sp.skLoaded = true;
    const r = await openSpaceContent(wsId);
    if (r.ok) {
      sp.unlockedAt = Date.now();
      diag('espaces', 'déverrouillé');
    }
    return r;
  },
  /** Rendu neuf après le verrouillage d'un autre espace : il reprend le contenu des espaces restés ouverts. */
  async reopen({ wsId }) {
    if (!spacesKit.isSpaceId(wsId) || !spaceReady(wsId)) return fail('Cet espace est verrouillé.');
    return openSpaceContent(wsId);
  },
  /**
   * Verrouille un espace : l'interface a déjà enregistré (et attendu cet enregistrement) puis retiré son
   * contenu. La file des espaces est vidée d'abord, au plus DRAIN_MS (voir lockDrain).
   */
  async lock({ wsId, route }, event) {
    await lockDrain();
    await waitSaves();
    sp.unlocked.delete(wsId);
    await clipboardWipe(); // ce qui a été copié de l'espace (ou d'un autre espace ouvert) ne lui survit pas
    selectionWipe();
    // Le processus des secrets a vu le contenu de cet espace : il meurt. D'autres espaces restent
    // ouverts : un processus neuf reprend la clé (sans elle, ils seraient verrouillés aussi).
    if (!sp.unlocked.size || !(await secretsRespawn())) lockAllSpaces();
    renewAfterLock(event, 'verrouillage-espace', route);
    return { ok: true };
  },
  /** `only` : ces espaces seulement (un espace qui n'a pas pu être enregistré reste ouvert). */
  async lockAll({ route, only }, event) {
    await lockDrain();
    await waitSaves();
    if (Array.isArray(only)) for (const id of only) sp.unlocked.delete(id);
    else sp.unlocked.clear();
    await clipboardWipe();
    selectionWipe();
    if (!sp.unlocked.size || !(await secretsRespawn())) lockAllSpaces();
    renewAfterLock(event, 'verrouillage-espaces', route);
    return { ok: true };
  },
  /**
   * Chiffrer un espace qui ne l'était pas : la clé doit être en mémoire (mot de passe créé à l'instant,
   * autre espace déverrouillé) ou le mot de passe est donné. Jamais pour ouvrir un espace déjà scellé
   * sans mot de passe : c'est le rôle de unlock.
   */
  async open({ wsId, secret }) {
    if (!spacesKit.isSpaceId(wsId)) return fail('Espace inconnu.');
    if (!sp.ks) return fail('Choisissez d’abord le mot de passe des espaces chiffrés.');
    if (sp.blobs.has(wsId) && !sp.unlocked.has(wsId)) return fail('Cet espace est verrouillé.');
    if (secret !== undefined) {
      if (!(await spaceSecret(secret, 'spUnlock'))) return badSecret();
      sp.skLoaded = true;
    } else if (!sp.skLoaded || !secrets.cur) return fail('Mot de passe requis.');
    // Espace qui devient chiffré : ses fichiers seront tous scellés au format MGLSPC2.
    if (!sp.blobs.has(wsId)) sp.v2.add(wsId);
    sp.unlocked.add(wsId);
    sp.unlockedAt = Date.now();
    return { ok: true };
  },
  /** Vérifie le mot de passe (avant de retirer le chiffrement d'un espace). */
  async verify({ secret }) {
    if (!(await spaceSecret(secret, 'spVerify'))) return badSecret();
    return { ok: true };
  },
  async changePassword({ current, password }) {
    const err = await newPasswordError(password).catch((e) => e.message);
    if (err) return fail(err);
    const r = await spaceSecret(current, 'spChangePassword', { hNew: handleOf(password) });
    if (!r) return { ok: false, error: 'Mot de passe actuel incorrect.', waitMs: spaceWait() };
    sp.ks = r.ks;
    await saveSpaceKeys();
    diag('espaces', 'mot de passe changé');
    return { ok: true };
  },
  async newRecoveryKey({ secret }) {
    const r = await spaceSecret(secret, 'spNewRecovery');
    if (!r) return badSecret();
    sp.ks = r.ks;
    await saveSpaceKeys();
    return { ok: true, recoveryKey: revealRef(r.rh) };
  },
  async setTouchId({ on, secret }) {
    if (!sp.ks) return fail('Aucun espace chiffré sur cet ordinateur.');
    if (!on) {
      // Retirer Touch ID se fait avec le mot de passe, ou pendant qu'un espace est ouvert.
      if (!sp.skLoaded && !(await spaceSecret(secret, 'spVerify'))) return badSecret();
      sp.ks = { ...sp.ks, system: null };
      await saveSpaceKeys();
      return { ok: true };
    }
    if (!touchIdAvailable() || !systemStore().ok) return fail('Touch ID n’est pas disponible sur cet ordinateur.');
    // La clé doit être confiée au trousseau du système, que seul ce processus atteint : elle y passe.
    const r = await spaceSecret(secret, 'spExport');
    if (!r) return badSecret();
    const sk = bufOf(r.sk);
    try {
      sp.ks = { ...sp.ks, system: systemWrap(sk) };
    } finally {
      vault.wipe(sk);
    }
    await saveSpaceKeys();
    return { ok: true };
  },
};
dataHandle('marginalia:spaces', async (event, op, args) => {
  const fn = Object.prototype.hasOwnProperty.call(spaceOps, op) ? spaceOps[op] : null;
  if (!fn) throw new Error('Opération inconnue');
  return secretsOp(() => fn(args && typeof args === 'object' ? args : {}, event));
});

// ── Bibliothèque de fichiers ─────────────────────────────────
// Fichiers d'un espace chiffré : le contenu en clair va du rendu au processus des secrets (et retour)
// par leur canal direct ; ce processus-ci ne lit et n'écrit que le chiffré, et garde toutes les
// vérifications (chemin, espace propriétaire, espace verrouillé).
/**
 * Élément NOUVEAU d'un espace ouvert (`space`, donné par le rendu) : il appartient à l'espace dès sa
 * première écriture, scellée, jamais en clair sur le disque (même après une coupure avant
 * l'enregistrement de la base). La capsule suivante décide ensuite (voir saveWithSpacesNow).
 * Déjà à un espace : il y reste. Rend true si l'élément vient d'être réclamé (à défaire si l'écriture échoue).
 */
function claimForSpace(id, space) {
  if (space === undefined) return false;
  if (!spacesKit.isSpaceId(space) || !spaceReady(space)) throw new SpaceLockedError();
  if (sp.owners.has(id)) return false;
  sp.owners.set(id, space);
  sp.pending.add(id); // un fichier de cet élément déjà écrit en clair reste lisible, et sera scellé
  sp.fresh.add(id);
  return true;
}
/** Écriture échouée : l'élément réclamé à l'instant ne reste pas noté à l'espace (propriétaire fantôme). */
function unclaim(id, space) {
  if (sp.owners.get(id) !== space) return;
  sp.owners.delete(id);
  sp.pending.delete(id);
  sp.fresh.delete(id);
}
const spaceOpt = (opts) => (opts && typeof opts === 'object' && opts.space !== undefined ? String(opts.space) : undefined);
dataHandle('marginalia:fileSealed', async (_e, id, space) => {
  libraryPath(id, 'x'); // identifiant vérifié
  const ws = sp.owners.get(id) || (typeof space === 'string' && spacesKit.isSpaceId(space) ? space : null);
  return !!ws && spaceReady(ws);
});
dataHandle('marginalia:storeFile', async (_e, id, fileName, data, opts) => {
  const file = libraryPath(id, fileName);
  const space = spaceOpt(opts);
  await secretsOp(() =>
    withFileLock(file, async () => {
      const claimed = claimForSpace(id, space);
      try {
        return await writeAtomic(file, await encodeFileFor(id, fileName, data));
      } catch (e) {
        // Seulement si aucun fichier de l'élément n'a été écrit (scellé) : sinon il garde son espace.
        if (claimed && !(await filesOf(id)).length) unclaim(id, space);
        throw e;
      }
    }),
  );
});
dataHandle('marginalia:readFile', async (_e, id, fileName) => {
  const r = await secretsOp(async () => decodeFile(id, fileName, await fsp.readFile(libraryPath(id, fileName))));
  if (r.ref) return r.ref;
  // Copie exacte : le Buffer déchiffré peut venir de la réserve partagée de Node (voir exactBytes).
  const out = exactBytes(r.buf);
  r.buf.fill(0);
  return out;
});
dataHandle('marginalia:deleteFile', async (_e, id, fileName) => {
  const file = libraryPath(id, fileName);
  assertFileReachable(id);
  await withFileLock(file, () => fsp.rm(file, { force: true }));
  if (/^source\./.test(String(fileName))) {
    for (const d of DERIVED_FILES) {
      const f = libraryPath(id, d);
      await withFileLock(f, () => fsp.rm(f, { force: true })).catch(() => {});
    }
  }
  // Remonte et retire les dossiers vides jusqu'à library/<id> inclus.
  const stop = path.join(libraryRoot(), id);
  let dir = path.dirname(file);
  while (dir === stop || isInside(dir, stop)) {
    try {
      await fsp.rmdir(dir);
    } catch {
      break;
    }
    if (dir === stop) break;
    dir = path.dirname(dir);
  }
});

// ── Images que Chromium ne décode pas (HEIC, TIFF) ───────────
// macOS : conversion en JPEG par l'outil système `sips` (aucun module natif). Fichiers temporaires
// dans le dossier temporaire de l'utilisateur, supprimés aussitôt.
// Windows / Linux : le preload n'expose pas cette fonction ; le rendu décode HEIC et TIFF avec un
// décodeur JS/WASM embarqué dans l'app (src/features/reader/image/convert.worker.ts).
dataHandle('marginalia:convertImage', async (_e, data, ext) => {
  if (!IS_MAC) throw new Error('Conversion par sips disponible sur macOS uniquement');
  const safeExt = String(ext).toLowerCase();
  if (!IMAGES.includes(safeExt)) throw new Error('Format d’image non pris en charge');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'marginalia-img-'));
  const src = path.join(dir, `source.${safeExt}`);
  const out = path.join(dir, 'converti.jpg');
  try {
    await fsp.writeFile(src, toBuffer(data));
    await new Promise((resolve, reject) => {
      require('node:child_process').execFile(
        '/usr/bin/sips',
        ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', src, '--out', out],
        { timeout: 60000 },
        (err) => (err ? reject(new Error('Conversion impossible : ' + err.message)) : resolve()),
      );
    });
    const buf = await fsp.readFile(out);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ── Dialogues ────────────────────────────────────────────────
function parentWindow() {
  return BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || undefined;
}

async function readPicked(file) {
  const buf = await fsp.readFile(file);
  return { name: path.basename(file), data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

dataHandle('marginalia:pickFiles', async () => {
  const r = await dialog.showOpenDialog(parentWindow(), {
    title: 'Importer des documents',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Documents, images et partages', extensions: ACCEPTED_OPEN },
      { name: 'Tous les fichiers', extensions: ['*'] },
    ],
  });
  if (r.canceled) return [];
  return Promise.all(r.filePaths.map(readPicked));
});

// Importer un dossier : tout son contenu compatible, sous-dossiers compris (fichiers cachés,
// paquets d'apps et dossiers système écartés). Plafonds : nombre de fichiers et taille totale.
const FOLDER_MAX_FILES = 300;
const FOLDER_MAX_BYTES = 1.5 * 1024 * 1024 * 1024;
const FOLDER_MAX_DEPTH = 6;
const FOLDER_SKIP = /^(node_modules|\$RECYCLE\.BIN|System Volume Information|__MACOSX|Traités)$|\.(app|photoslibrary|bundle)$/i;
async function collectFolder(root) {
  const out = [];
  let bytes = 0;
  let skipped = 0;
  let truncated = false;
  async function walk(dir, depth) {
    if (truncated || depth > FOLDER_MAX_DEPTH) return;
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'fr', { numeric: true }));
    for (const e of entries) {
      if (truncated) return;
      if (e.name.startsWith('.') || e.name.startsWith('~$')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!FOLDER_SKIP.test(e.name)) await walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      const ext = path.extname(e.name).slice(1).toLowerCase();
      if (!ACCEPTED.includes(ext)) {
        skipped++;
        continue;
      }
      const st = await fsp.stat(full).catch(() => null);
      if (!st || !st.size) continue;
      if (out.length >= FOLDER_MAX_FILES || bytes + st.size > FOLDER_MAX_BYTES) {
        truncated = true;
        return;
      }
      bytes += st.size;
      out.push(full);
    }
  }
  await walk(root, 0);
  return { paths: out, skipped, truncated };
}
dataHandle('marginalia:pickFolder', async () => {
  const r = await dialog.showOpenDialog(parentWindow(), { title: 'Importer un dossier', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths.length) return null;
  const root = r.filePaths[0];
  const { paths, skipped, truncated } = await collectFolder(root);
  const files = [];
  for (const p of paths) {
    try {
      files.push(await readPicked(p));
    } catch {
      /* fichier illisible : ignoré */
    }
  }
  return { folder: path.basename(root), files, skipped, truncated };
});

dataHandle('marginalia:saveText', async (_e, defaultName, content) => {
  const ext = path.extname(String(defaultName)).slice(1).toLowerCase() || 'md';
  const r = await dialog.showSaveDialog(parentWindow(), {
    defaultPath: path.join(app.getPath('documents'), safeDefaultName(defaultName)),
    filters: [
      { name: ext === 'md' ? 'Markdown' : ext.toUpperCase(), extensions: [ext] },
      { name: 'Texte', extensions: ['txt'] },
    ],
  });
  if (r.canceled || !r.filePath) return false;
  await writeAtomic(r.filePath, Buffer.from(String(content), 'utf8'));
  return true;
});

dataHandle('marginalia:openDocx', async () => {
  const r = await dialog.showOpenDialog(parentWindow(), {
    title: 'Ouvrir un document Word',
    properties: ['openFile'],
    filters: [{ name: 'Document Word', extensions: ['docx'] }],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const file = r.filePaths[0];
  const picked = await readPicked(file);
  externalAllowed.delete(path.resolve(file));
  externalAllowed.add(path.resolve(file));
  saveExternalAllowed();
  return { path: file, name: picked.name, data: picked.data };
});

/**
 * Réécrit un .docx déjà présent sur le disque (jamais de création) après copie .bak.
 * Seuls les fichiers choisis par l'utilisateur dans « Ouvrir un .docx » (cette session ou une précédente,
 * liste tenue par ce processus : voir externalAllowed) peuvent être réécrits.
 */
dataHandle('marginalia:writeExternal', async (_e, target, data) => {
  if (typeof target !== 'string' || !path.isAbsolute(target) || path.extname(target).toLowerCase() !== '.docx') {
    throw new Error('Seuls les fichiers .docx existants peuvent être réécrits');
  }
  if (!externalAllowed.has(path.resolve(target))) throw new Error('Ce fichier n’a pas été ouvert dans Marginalia');
  const st = await fsp.stat(target); // lève ENOENT si le fichier n'existe pas
  if (!st.isFile()) throw new Error('Ce chemin n’est pas un fichier');
  await fsp.copyFile(target, target + '.bak');
  await writeAtomic(target, toBuffer(data));
});

const SAVE_FILTERS = {
  docx: { name: 'Document Word', extensions: ['docx'] },
  pdf: { name: 'PDF', extensions: ['pdf'] },
  md: { name: 'Markdown', extensions: ['md'] },
  html: { name: 'Page web', extensions: ['html'] },
  txt: { name: 'Texte', extensions: ['txt'] },
  png: { name: 'Image PNG', extensions: ['png'] },
  svg: { name: 'Image SVG', extensions: ['svg'] },
  marginalia: { name: 'Partage Marginalia', extensions: ['marginalia'] },
  xlsx: { name: 'Classeur Excel', extensions: ['xlsx'] },
};

// Polices installées : liste native de macOS (NSFontManager via JavaScript for Automation),
// repli sur system_profiler ; Windows : noms lus dans les fichiers de polices (electron/fontnames.cjs,
// aucun programme lancé) ;
// Linux : fc-list. Aucun accès réseau ; résultat mis en cache pour la session.
let fontCache = null;
// ── Fenêtre : déplacement par la barre du haut, sans zone « app-region » CSS ──
// Sur macOS, les zones de glissement CSS sont recalculées à chaque changement de mise en page
// (sélection de texte, barres flottantes) et peuvent provoquer des saccades ou un « zoom »
// involontaire de la fenêtre. On déplace donc la fenêtre nous-mêmes.
// Sous Windows, les barres du haut utilisent -webkit-app-region: drag (classe .platform-win) :
// accrochage aux bords, double-clic et menu système natifs ; ce déplacement en JS n'y sert plus.
let dragTimer = null;
function stopDrag() {
  if (dragTimer) clearInterval(dragTimer);
  dragTimer = null;
}
handle('marginalia:windowDragStart', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isFullScreen()) return;
  stopDrag();
  const start = screen.getCursorScreenPoint();
  const [wx, wy] = win.getPosition();
  diag('fenetre', 'drag-start', { cursor: start, bounds: win.getBounds(), max: win.isMaximized() });
  const dx = start.x - wx;
  const dy = start.y - wy;
  const t0 = Date.now();
  dragTimer = setInterval(() => {
    if (win.isDestroyed() || Date.now() - t0 > 20000) return stopDrag();
    const p = screen.getCursorScreenPoint();
    win.setPosition(Math.round(p.x - dx), Math.round(p.y - dy));
  }, 8);
});
handle('marginalia:windowDragEnd', async () => stopDrag());
handle('marginalia:windowDoubleClick', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isFullScreen()) return;
  let action = 'Maximize'; // Windows / Linux : agrandir ou restaurer
  if (IS_MAC) {
    try {
      action = systemPreferences.getUserDefault('AppleActionOnDoubleClick', 'string') || 'Maximize';
    } catch {
      action = 'Maximize';
    }
  }
  diag('fenetre', 'double-clic barre', { action, max: win.isMaximized(), bounds: win.getBounds() });
  if (action === 'Minimize') win.minimize();
  else if (action === 'None') return;
  else if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
// Thème natif (menus, fond de fenêtre) aligné sur le choix de l'utilisateur. Hors macOS, les
// boutons de fenêtre (titleBarOverlay) prennent les couleurs du thème affiché (clair, sombre, sépia).
const HEX = /^#[0-9a-f]{6}$/i;
function overlayFor(dark) {
  return { color: dark ? '#121110' : '#efebe3', symbolColor: dark ? '#c4bcae' : '#4a443a', height: TITLEBAR_H };
}
handle('marginalia:setTheme', async (e, mode, titleBar) => {
  nativeTheme.themeSource = mode === 'dark' ? 'dark' : mode === 'system' ? 'system' : 'light';
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isDestroyed()) return;
  const bg = titleBar && HEX.test(titleBar.color) ? titleBar.color : nativeTheme.shouldUseDarkColors ? '#121110' : '#efebe3';
  win.setBackgroundColor(bg);
  if (!IS_MAC && typeof win.setTitleBarOverlay === 'function') {
    const o = overlayFor(nativeTheme.shouldUseDarkColors);
    if (titleBar && HEX.test(titleBar.color)) o.color = titleBar.color;
    if (titleBar && HEX.test(titleBar.symbolColor)) o.symbolColor = titleBar.symbolColor;
    try {
      win.setTitleBarOverlay(o);
    } catch (err) {
      diag('fenetre', 'titleBarOverlay', err && err.message);
    }
  }
});

// Journal depuis le rendu : 120 lignes par minute au plus (une boucle d'erreurs ne remplit pas le disque).
let rendererDiagWindow = 0;
let rendererDiagCount = 0;
handle('marginalia:diag', async (_e, ...parts) => {
  const now = Date.now();
  if (now - rendererDiagWindow > 60000) {
    if (rendererDiagCount > 120) diag('renderer', `… ${rendererDiagCount - 120} lignes ignorées (limite de débit)`);
    rendererDiagWindow = now;
    rendererDiagCount = 0;
  }
  if (++rendererDiagCount > 120) return;
  diag('renderer', ...parts.slice(0, 8));
});

// ── Import depuis l'app Livres d'Apple (EPUB et PDF sans DRM) ──
// Les EPUB de Livres sont des « paquets » (dossiers *.epub). On les lit en local, on écarte ceux
// protégés (FairPlay : META-INF/sinf.xml ; Adobe : rights.xml ; encryption.xml hors polices),
// puis on les rezippe au format EPUB standard (mimetype en premier, non compressé).
const BOOKS_DIRS = () => [
  path.join(os.homedir(), 'Library/Mobile Documents/iCloud~com~apple~iBooks/Documents'),
  path.join(os.homedir(), 'Library/Containers/com.apple.BKAgentService/Data/Documents/iBooks/Books'),
];
const FONT_OBFUSCATION = ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'];
function decodeXml(t) {
  return String(t || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .trim();
}
async function epubPackageInfo(dir) {
  const meta = path.join(dir, 'META-INF');
  const exists = async (f) => !!(await fsp.stat(f).catch(() => null));
  let drm = null;
  if (await exists(path.join(meta, 'sinf.xml'))) drm = 'Apple';
  else if (await exists(path.join(meta, 'rights.xml'))) drm = 'Adobe';
  else {
    const enc = await fsp.readFile(path.join(meta, 'encryption.xml'), 'utf8').catch(() => null);
    if (enc) {
      const algos = [...enc.matchAll(/Algorithm="([^"]+)"/g)].map((m) => m[1]);
      if (/EncryptedKey/.test(enc) || algos.some((a) => !FONT_OBFUSCATION.includes(a))) drm = 'inconnu';
    }
  }
  let title = '';
  let author = '';
  try {
    const container = await fsp.readFile(path.join(meta, 'container.xml'), 'utf8');
    const opfRel = (container.match(/full-path="([^"]+)"/) || [])[1];
    if (opfRel) {
      const opf = await fsp.readFile(path.join(dir, opfRel), 'utf8');
      title = decodeXml((opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/) || [])[1]);
      author = decodeXml((opf.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/) || [])[1]);
    }
  } catch {
    /* métadonnées absentes : on garde le nom du dossier */
  }
  return { drm, title, author };
}
dataHandle('marginalia:appleBooksScan', async () => {
  if (!APPLE_BOOKS) return [];
  const out = [];
  for (const base of BOOKS_DIRS()) {
    let entries = [];
    try {
      entries = await fsp.readdir(base, { withFileTypes: true });
    } catch {
      continue; // dossier absent ou non autorisé
    }
    for (const e of entries) {
      const full = path.join(base, e.name);
      const lower = e.name.toLowerCase();
      if (e.name.startsWith('.')) {
        // Livre resté dans iCloud (« .Titre.epub.icloud ») : on demande son téléchargement ;
        // la surveillance du dossier relancera la synchro quand il sera arrivé.
        const m = e.name.match(/^\.(.+\.(epub|pdf))\.icloud$/i);
        if (m && IS_MAC) {
          const real = path.join(base, m[1]);
          require('child_process').execFile('/usr/bin/brctl', ['download', real], { timeout: 30000 }, () => {});
          out.push({ path: real, name: m[1], kind: m[2].toLowerCase(), title: m[1].replace(/\.(epub|pdf)$/i, ''), author: '', drm: null, pending: true });
        }
        continue;
      }
      if (lower.endsWith('.epub')) {
        if (e.isDirectory()) {
          const info = await epubPackageInfo(full);
          out.push({ path: full, name: e.name, kind: 'epub', title: info.title || e.name.replace(/\.epub$/i, ''), author: info.author, drm: info.drm });
        } else {
          out.push({ path: full, name: e.name, kind: 'epub', title: e.name.replace(/\.epub$/i, ''), author: '', drm: null });
        }
      } else if (lower.endsWith('.pdf') && e.isFile()) {
        out.push({ path: full, name: e.name, kind: 'pdf', title: e.name.replace(/\.pdf$/i, ''), author: '', drm: null });
      }
    }
  }
  const seen = new Set();
  return out
    .sort((a, b) => Number(!!a.pending) - Number(!!b.pending)) // un exemplaire présent l'emporte sur un fantôme iCloud
    .filter((b) => (seen.has(b.name) ? false : seen.add(b.name)))
    .sort((a, b) => a.title.localeCompare(b.title, 'fr'));
});
// Surveillance des dossiers de Livres : un livre ajouté sur l'iPhone arrive par iCloud,
// et l'app est prévenue (sans réseau de son côté : c'est macOS qui synchronise).
let booksWatchers = null;
let booksTimer = null;
dataHandle('marginalia:appleBooksWatch', async () => {
  if (!APPLE_BOOKS) return false;
  if (booksWatchers) return true;
  booksWatchers = [];
  const notify = () => {
    clearTimeout(booksTimer);
    booksTimer = setTimeout(() => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:appleBooksChanged');
    }, 2500);
  };
  // Dossier des annotations (AEAnnotation) : surlignages, notes, signets et position reçus par iCloud.
  for (const base of [...BOOKS_DIRS(), AE_DIR()]) {
    try {
      booksWatchers.push(fs.watch(base, { persistent: false }, notify));
    } catch {
      /* dossier absent ou non autorisé */
    }
  }
  return booksWatchers.length > 0;
});
dataHandle('marginalia:appleBooksRead', async (_e, p) => {
  if (!APPLE_BOOKS) throw new Error('App Livres indisponible sur ce système');
  const allowed = typeof p === 'string' && BOOKS_DIRS().some((d) => isInside(path.resolve(p), d));
  if (!allowed) throw new Error('Chemin non autorisé');
  const st = await fsp.stat(p);
  if (!st.isDirectory()) {
    const buf = await fsp.readFile(p);
    return { name: path.basename(p), data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  }
  const info = await epubPackageInfo(p);
  if (info.drm) throw new Error(`Livre protégé (DRM ${info.drm})`);
  const { execFile } = require('child_process');
  const tmp = path.join(os.tmpdir(), `marginalia-book-${crypto.randomBytes(6).toString('hex')}.epub`);
  const zip = (args) =>
    new Promise((resolve, reject) =>
      execFile('/usr/bin/zip', args, { cwd: p, timeout: 120000, maxBuffer: 16 * 1024 * 1024 }, (err) => (err ? reject(err) : resolve())),
    );
  try {
    await zip(['-X0', '-q', tmp, 'mimetype']);
    await zip(['-rX9', '-q', tmp, '.', '-x', 'mimetype', '-x', '.*', '-x', '*/.*', '-x', 'iTunesMetadata*.plist']);
    const buf = await fsp.readFile(tmp);
    return { name: path.basename(p), data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  } finally {
    fsp.unlink(tmp).catch(() => {});
  }
});

// ── Annotations de Livres (surlignages, notes, signets, position) ──
// Lecture seule des bases de Livres : on copie la base (+ -wal, -shm) dans un dossier temporaire,
// puis on l'interroge avec l'outil système sqlite3 (aucun module natif). L'original n'est jamais
// ouvert par sqlite3, donc jamais modifié. Schéma non documenté par Apple : colonnes vérifiées
// (PRAGMA table_info), valeurs inconnues ignorées, écarts consignés dans le journal de diagnostic.
const IBOOKSX_DOCS = () => path.join(os.homedir(), 'Library/Containers/com.apple.iBooksX/Data/Documents');
const AE_DIR = () => path.join(IBOOKSX_DOCS(), 'AEAnnotation');
const BK_DIR = () => path.join(IBOOKSX_DOCS(), 'BKLibrary');
const APPLE_EPOCH_S = 978307200; // 1er janvier 2001, en secondes Unix
const BOOKS_DENIED =
  'macOS refuse l’accès aux données de Livres. Autorisez Marginalia dans Réglages système › Confidentialité et sécurité › Accès complet au disque, puis relancez Marginalia. Après une mise à jour, macOS ne reconnaît plus l’ancienne autorisation même si la case paraît cochée : retirez Marginalia de la liste (« − »), ajoutez-la de nouveau (« + »), puis relancez.';
let sqliteBinCache = null;
function sqliteBin() {
  if (sqliteBinCache) return sqliteBinCache;
  const candidates = IS_MAC ? ['/usr/bin/sqlite3'] : ['/usr/bin/sqlite3', '/usr/local/bin/sqlite3', '/bin/sqlite3'];
  sqliteBinCache = candidates.find((c) => fs.existsSync(c)) || 'sqlite3';
  return sqliteBinCache;
}
const isDenied = (e) => !!e && (e.code === 'EPERM' || e.code === 'EACCES');
/** Base la plus récente d'un dossier (« AEAnnotation_v10312011_1727_local.sqlite »…). */
async function newestDb(dir, prefix) {
  const names = await fsp.readdir(dir); // ENOENT / EPERM remontent à l'appelant
  let best = null;
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith('.sqlite')) continue;
    const st = await fsp.stat(path.join(dir, n)).catch(() => null);
    if (st && st.isFile() && (!best || st.mtimeMs > best.mtime)) best = { file: path.join(dir, n), mtime: st.mtimeMs };
  }
  return best ? best.file : null;
}
/** Copie la base et ses fichiers -wal / -shm (même nom de base) dans `tmp`. */
async function snapshotDb(file, tmp) {
  const dst = path.join(tmp, path.basename(file));
  await fsp.copyFile(file, dst);
  for (const ext of ['-wal', '-shm']) await fsp.copyFile(file + ext, dst + ext).catch(() => {});
  return dst;
}
function sqlJson(db, sql) {
  const { execFile } = require('child_process');
  const run = (args) =>
    new Promise((resolve, reject) =>
      execFile(sqliteBin(), args, { timeout: 60000, maxBuffer: 128 * 1024 * 1024 }, (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim())) : resolve(String(out)))),
    );
  // -readonly d'abord ; sur la COPIE seulement, nouvel essai sans (WAL sans -shm, vieux sqlite3).
  return run(['-readonly', '-json', db, sql])
    .catch(() => run(['-json', db, sql]))
    .then((out) => (out.trim() ? JSON.parse(out) : []));
}
async function tableColumns(db, table) {
  const rows = await sqlJson(db, `PRAGMA table_info(${table})`);
  return new Set(rows.map((r) => String(r.name).toUpperCase()));
}
/** SELECT des colonnes voulues ; une colonne absente vaut NULL (et c'est noté au diagnostic). */
function selectCols(cols, wanted, table) {
  const missing = wanted.filter((c) => !cols.has(c));
  if (missing.length) diag('livres', 'colonnes absentes', table, missing);
  return wanted.map((c) => (cols.has(c) ? c : `NULL AS ${c}`)).join(', ');
}
const appleDate = (v) => (typeof v === 'number' && isFinite(v) && v > 0 ? Math.round((v + APPLE_EPOCH_S) * 1000) : null);
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

dataHandle('marginalia:appleBooksAnnotations', async () => {
  if (!APPLE_BOOKS) return { status: 'absent', message: 'L’app Livres n’existe que sur Mac.', books: [] };
  let aeFile = null;
  let bkFile = null;
  try {
    aeFile = await newestDb(AE_DIR(), 'AEAnnotation');
    bkFile = await newestDb(BK_DIR(), 'BKLibrary').catch((e) => {
      if (isDenied(e)) throw e;
      return null;
    });
  } catch (e) {
    if (isDenied(e)) return { status: 'denied', message: BOOKS_DENIED, books: [] };
    if (e && e.code === 'ENOENT') return { status: 'absent', message: 'Aucune donnée de Livres sur ce Mac.', books: [] };
    diag('livres', 'lecture du dossier', e && e.message);
    return { status: 'error', message: String((e && e.message) || e), books: [] };
  }
  if (!aeFile) return { status: 'absent', message: 'Aucune donnée d’annotation de Livres sur ce Mac.', books: [] };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'marginalia-livres-'));
  try {
    let ae;
    let bk = null;
    try {
      ae = await snapshotDb(aeFile, tmp);
      if (bkFile) bk = await snapshotDb(bkFile, tmp).catch((e) => (isDenied(e) ? Promise.reject(e) : null));
    } catch (e) {
      if (isDenied(e)) return { status: 'denied', message: BOOKS_DENIED, books: [] };
      throw e;
    }
    // Annotations
    const aCols = await tableColumns(ae, 'ZAEANNOTATION');
    if (!aCols.has('ZANNOTATIONASSETID') || !aCols.has('ZANNOTATIONLOCATION')) {
      diag('livres', 'schéma inattendu (ZAEANNOTATION)', [...aCols]);
      return { status: 'error', message: 'Format des données de Livres non reconnu (version de Livres trop récente ?).', books: [] };
    }
    const A = ['ZANNOTATIONASSETID', 'ZANNOTATIONUUID', 'ZANNOTATIONSELECTEDTEXT', 'ZANNOTATIONREPRESENTATIVETEXT', 'ZANNOTATIONNOTE', 'ZANNOTATIONLOCATION', 'ZANNOTATIONSTYLE', 'ZANNOTATIONISUNDERLINE', 'ZANNOTATIONTYPE', 'ZANNOTATIONDELETED', 'ZANNOTATIONCREATIONDATE', 'ZANNOTATIONMODIFICATIONDATE'];
    const rows = await sqlJson(ae, `SELECT ${selectCols(aCols, A, 'ZAEANNOTATION')} FROM ZAEANNOTATION WHERE ZANNOTATIONASSETID IS NOT NULL`);
    const byAsset = new Map();
    const unknownTypes = new Set();
    for (const r of rows) {
      const text = str(r.ZANNOTATIONSELECTEDTEXT);
      const t = Number(r.ZANNOTATIONTYPE);
      let type = null;
      if (t === 2) type = 'highlight';
      else if (t === 1) type = text.trim() ? 'highlight' : 'bookmark';
      else if (t === 3) type = 'position';
      else if (text.trim()) type = 'highlight';
      else unknownTypes.add(r.ZANNOTATIONTYPE);
      const cfi = str(r.ZANNOTATIONLOCATION);
      if (!type || !cfi.startsWith('epubcfi(')) continue;
      const uuid = str(r.ZANNOTATIONUUID) || `${r.ZANNOTATIONASSETID}|${cfi}|${type}`;
      const style = Number.isInteger(r.ZANNOTATIONSTYLE) ? r.ZANNOTATIONSTYLE : null;
      const created = appleDate(r.ZANNOTATIONCREATIONDATE);
      const a = {
        uuid,
        type,
        text,
        note: str(r.ZANNOTATIONNOTE),
        cfi,
        style,
        underline: Number(r.ZANNOTATIONISUNDERLINE) === 1,
        created,
        modified: appleDate(r.ZANNOTATIONMODIFICATIONDATE) || created,
        deleted: Number(r.ZANNOTATIONDELETED) === 1,
      };
      const key = str(r.ZANNOTATIONASSETID);
      if (!byAsset.has(key)) byAsset.set(key, []);
      byAsset.get(key).push(a);
    }
    if (unknownTypes.size) diag('livres', 'types d’annotation ignorés', [...unknownTypes]);
    // Bibliothèque de Livres : titre, auteur, chemin, progression, protection.
    const assets = new Map();
    if (bk) {
      const bCols = await tableColumns(bk, 'ZBKLIBRARYASSET');
      if (bCols.has('ZASSETID')) {
        const B = ['ZASSETID', 'ZTITLE', 'ZAUTHOR', 'ZPATH', 'ZREADINGPROGRESS', 'ZLASTOPENDATE', 'ZISPROTECTED', 'ZDRMS'];
        for (const r of await sqlJson(bk, `SELECT ${selectCols(bCols, B, 'ZBKLIBRARYASSET')} FROM ZBKLIBRARYASSET`)) assets.set(str(r.ZASSETID), r);
      } else diag('livres', 'schéma inattendu (ZBKLIBRARYASSET)', [...bCols]);
    }
    const books = [];
    for (const id of new Set([...assets.keys(), ...byAsset.keys()])) {
      const r = assets.get(id) || {};
      const p = str(r.ZPATH);
      let prot = Number(r.ZISPROTECTED) === 1 || (r.ZDRMS != null && r.ZDRMS !== 0 && r.ZDRMS !== '');
      // Paquet EPUB présent sur le disque : la détection de DRM de l'import fait foi aussi.
      if (!prot && p && p.toLowerCase().endsWith('.epub')) {
        const st = await fsp.stat(p).catch(() => null);
        if (st && st.isDirectory()) prot = !!(await epubPackageInfo(p)).drm;
      }
      const prog = typeof r.ZREADINGPROGRESS === 'number' && r.ZREADINGPROGRESS >= 0 && r.ZREADINGPROGRESS <= 1 ? r.ZREADINGPROGRESS : null;
      books.push({
        assetId: id,
        title: str(r.ZTITLE),
        author: str(r.ZAUTHOR),
        path: p,
        fileName: p ? path.basename(p) : '',
        progress: prog,
        lastOpened: appleDate(r.ZLASTOPENDATE),
        protected: prot,
        annotations: byAsset.get(id) || [],
      });
    }
    return { status: 'ok', books };
  } catch (e) {
    diag('livres', 'lecture des annotations', e && e.message);
    if (isDenied(e)) return { status: 'denied', message: BOOKS_DENIED, books: [] };
    return { status: 'error', message: String((e && e.message) || e), books: [] };
  } finally {
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// ── Boîte de dépôt (dossier synchronisé avec le téléphone) ──
// Un dossier d'iCloud Drive (Mac), de OneDrive ou de Documents (ailleurs) où le téléphone dépose
// des fichiers. Le processus principal seul connaît le chemin : le rendu ne désigne un fichier que
// par son nom, vérifié ici (nom simple, fichier ordinaire de premier niveau). Un fichier traité est
// rangé dans « Traités », jamais supprimé.
const INBOX_DONE_DIR = 'Traités';
const INBOX_MAX_BYTES = 200 * 1024 * 1024;
const INBOX_IGNORED = new Set(['.ds_store', 'desktop.ini', 'thumbs.db']);
const inboxConfigPath = () => path.join(userData(), 'inbox.json');
const ICLOUD_DRIVE = () => path.join(os.homedir(), 'Library/Mobile Documents/com~apple~CloudDocs');
function oneDriveDir() {
  const d = process.env.OneDrive;
  if (!d || !path.isAbsolute(d)) return null;
  try {
    return fs.statSync(d).isDirectory() ? path.resolve(d) : null;
  } catch {
    return null;
  }
}
function inboxDefaultDir() {
  // Tests uniquement (MARGINALIA_E2E=1) : dossier par défaut imposé.
  if (E2E && process.env.MARGINALIA_INBOX_DIR) return path.resolve(process.env.MARGINALIA_INBOX_DIR);
  if (IS_MAC) return path.join(ICLOUD_DRIVE(), 'Marginalia');
  if (IS_WIN) {
    const od = oneDriveDir();
    if (od) return path.join(od, 'Marginalia');
  }
  return path.join(app.getPath('documents'), 'Marginalia');
}
const sameOrInside = (p, base) => path.relative(base, p) === '' || isInside(p, base);
function inboxCloud(dir) {
  if (sameOrInside(dir, ICLOUD_DRIVE())) return 'icloud';
  const od = oneDriveDir();
  if (od && sameOrInside(dir, od)) return 'onedrive';
  return null;
}
let inboxDirCache = null;
function inboxDir() {
  if (inboxDirCache) return inboxDirCache;
  let dir = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(inboxConfigPath(), 'utf8'));
    if (cfg && typeof cfg.dir === 'string' && path.isAbsolute(cfg.dir)) dir = path.resolve(cfg.dir);
  } catch {
    /* pas encore de choix : dossier par défaut */
  }
  inboxDirCache = dir || inboxDefaultDir();
  return inboxDirCache;
}
async function setInboxDir(dir) {
  // null : retour au dossier par défaut (on n'enregistre pas de chemin, il suit la machine).
  await writeAtomic(inboxConfigPath(), JSON.stringify(dir ? { dir } : {}));
  inboxDirCache = null;
}
async function inboxInfo() {
  const dir = inboxDir();
  const defaultDir = inboxDefaultDir();
  const st = await fsp.stat(dir).catch(() => null);
  return { dir, defaultDir, isDefault: path.relative(defaultDir, dir) === '', exists: !!(st && st.isDirectory()), cloud: inboxCloud(dir) };
}

let inboxWatcher = null;
let inboxTimer = null;
// Dossier synchronisé activé (réglage « Boîte de dépôt ») : sinon seuls les envois par le Wi-Fi sont lus.
let inboxCloudOn = false;
// Réception par le Wi-Fi : dossier local, dans les données de l'app (jamais synchronisé). Un fichier
// traité y est effacé (son contenu est dans la bibliothèque ou la base), pas rangé dans « Traités ».
const wifiDir = () => path.join(userData(), 'wifi-recus');
function inboxBroadcast() {
  clearTimeout(inboxTimer);
  inboxTimer = setTimeout(() => {
    inboxTimer = null;
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:inboxChanged');
  }, 1500);
}
function stopInboxWatch() {
  clearTimeout(inboxTimer);
  inboxTimer = null;
  if (inboxWatcher) {
    try {
      inboxWatcher.close();
    } catch {
      /* déjà fermé */
    }
  }
  inboxWatcher = null;
}
async function startInboxWatch() {
  const dir = inboxDir();
  try {
    await fsp.mkdir(path.join(dir, INBOX_DONE_DIR), { recursive: true });
  } catch (e) {
    throw new Error(`Impossible de créer le dossier de la Boîte de dépôt (${(e && e.code) || (e && e.message) || e}).`);
  }
  if (inboxWatcher) return;
  try {
    const w = fs.watch(dir, { persistent: false }, inboxBroadcast);
    // Dossier supprimé ou démonté : on arrête sans faire tomber l'app (enable() la relancera).
    w.on('error', (e) => {
      diag('boîte de dépôt', 'surveillance', e && e.message);
      if (inboxWatcher === w) stopInboxWatch();
    });
    inboxWatcher = w;
  } catch (e) {
    throw new Error(`Impossible de surveiller le dossier de la Boîte de dépôt (${(e && e.code) || (e && e.message) || e}).`);
  }
}
/** Changement de dossier : la surveillance suit si elle était active. */
async function switchInboxDir(dir) {
  const watching = !!inboxWatcher;
  stopInboxWatch();
  await setInboxDir(dir);
  if (watching) await startInboxWatch();
  return inboxInfo();
}
function inboxSkipped(name) {
  return !name || name.startsWith('.') || name.startsWith('~$') || name === INBOX_DONE_DIR || INBOX_IGNORED.has(name.toLowerCase());
}
/** Fichier désigné par le rendu : nom simple, fichier ordinaire (pas un lien) de premier niveau, reçu
 * par le Wi-Fi (cherché d'abord) ou dans le dossier synchronisé. */
async function inboxFile(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\\\0]/.test(name) || path.basename(name) !== name) {
    throw new Error('Nom de fichier invalide.');
  }
  for (const [dir, wifi] of [[wifiDir(), true], [inboxDir(), false]]) {
    if (!wifi && !inboxCloudOn) continue;
    const full = path.join(dir, name);
    if (!isInside(full, dir) || path.dirname(full) !== path.resolve(dir)) throw new Error('Nom de fichier invalide.');
    const st = await fsp.lstat(full).catch(() => null);
    if (!st) continue;
    if (!st.isFile()) throw new Error(`« ${name} » n'est pas un fichier.`);
    return { full, st, wifi };
  }
  throw new Error(`« ${name} » n'est plus dans la Boîte de dépôt.`);
}
const fsReason = (e) => (e && e.code === 'EACCES') || (e && e.code === 'EPERM') ? 'accès refusé' : (e && e.code) || (e && e.message) || String(e);

dataHandle('marginalia:inboxInfo', () => inboxInfo());
dataHandle('marginalia:inboxEnable', async () => {
  await startInboxWatch();
  inboxCloudOn = true;
  return inboxInfo();
});
dataHandle('marginalia:inboxDisable', async () => {
  inboxCloudOn = false;
  stopInboxWatch();
});
dataHandle('marginalia:inboxChoose', async () => {
  const current = inboxDir();
  const r = await dialog.showOpenDialog(parentWindow(), {
    title: 'Choisir le dossier de la Boîte de dépôt',
    defaultPath: fs.existsSync(current) ? current : path.dirname(current),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const dir = path.resolve(r.filePaths[0]);
  if (dir === path.resolve(userData()) || isInside(dir, userData()) || isInside(userData(), dir)) {
    throw new Error('Choisissez un dossier en dehors des données de Marginalia.');
  }
  return switchInboxDir(dir);
});
dataHandle('marginalia:inboxReset', () => switchInboxDir(null));
// Téléchargements iCloud demandés (une fois par fichier et par minute au plus).
const inboxAsked = new Map();
function inboxDownload(full) {
  const t = inboxAsked.get(full) || 0;
  if (Date.now() - t < 60000) return;
  inboxAsked.set(full, Date.now());
  require('child_process').execFile('/usr/bin/brctl', ['download', full], { timeout: 120000 }, (err) => {
    if (err) diag('boite', 'téléchargement iCloud', path.basename(full), String(err.message || err));
  });
}
// Un fichier qui arrive d'iCloud ne change pas toujours le dossier (pas d'avis de fs.watch) :
// tant que quelque chose est en attente, on prévient l'interface toutes les 4 s pour qu'elle relise.
let inboxRecheck = null;
function inboxRecheckSoon() {
  if (inboxRecheck || !inboxWatcher) return;
  inboxRecheck = setTimeout(() => {
    inboxRecheck = null;
    if (!inboxWatcher) return;
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:inboxChanged');
  }, 4000);
}
/** Fichiers complets reçus par le Wi-Fi (les envois en cours sont des « .part-… » cachés). */
async function wifiList() {
  let entries = [];
  try {
    entries = await fsp.readdir(wifiDir(), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || inboxSkipped(e.name)) continue;
    const st = await fsp.stat(path.join(wifiDir(), e.name)).catch(() => null);
    if (st && st.isFile()) out.push({ name: e.name, size: st.size, mtime: st.mtimeMs, source: 'wifi' });
  }
  return out;
}
dataHandle('marginalia:inboxList', async () => {
  const wifi = await wifiList();
  if (!inboxCloudOn) return wifi.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name, 'fr'));
  const dir = inboxDir();
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) throw new Error(`Lecture de la Boîte de dépôt impossible (${fsReason(e)}).`);
  }
  const now = Date.now();
  const files = [...wifi];
  const pending = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    // Fichier resté dans iCloud (« .Nom.pdf.icloud ») : on demande son téléchargement ;
    // la surveillance du dossier préviendra l'interface quand il sera arrivé.
    const m = e.name.match(/^\.(.+)\.icloud$/);
    if (m && e.isFile()) {
      if (inboxSkipped(m[1]) || /[/\\]/.test(m[1])) continue;
      if (IS_MAC) inboxDownload(path.join(dir, m[1]));
      const st = await fsp.stat(full).catch(() => null);
      pending.push({ name: m[1], size: 0, mtime: st ? st.mtimeMs : now, pending: true });
      continue;
    }
    if (inboxSkipped(e.name) || !e.isFile()) continue;
    const st = await fsp.stat(full).catch(() => null);
    if (!st || !st.isFile()) continue;
    // Copie en cours (fichier vide tout juste créé) : on attend le prochain passage.
    if (st.size === 0 && now - st.mtimeMs < 3000) continue;
    // macOS récent : un fichier iCloud pas encore téléchargé garde son vrai nom mais n'occupe
    // aucun bloc sur le disque (fichier « sans données »). On demande son téléchargement et on
    // le signale en attente ; une nouvelle lecture du dossier est programmée.
    if (IS_MAC && st.size > 0 && st.blocks === 0) {
      inboxDownload(full);
      pending.push({ name: e.name, size: st.size, mtime: st.mtimeMs, pending: true });
      continue;
    }
    files.push({ name: e.name, size: st.size, mtime: st.mtimeMs });
  }
  if (pending.length) inboxRecheckSoon();
  const present = new Set(files.map((f) => f.name));
  return [...files, ...pending.filter((p) => !present.has(p.name))].sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name, 'fr'));
});
dataHandle('marginalia:inboxRead', async (_e, name) => {
  const { full, st } = await inboxFile(name);
  if (st.size > INBOX_MAX_BYTES) throw new Error(`« ${name} » est trop volumineux (plus de 200 Mo).`);
  let buf;
  try {
    buf = await fsp.readFile(full);
  } catch (e) {
    throw new Error(`Lecture de « ${name} » impossible (${fsReason(e)}).`);
  }
  return { name, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
});
dataHandle('marginalia:inboxDone', async (_e, name) => {
  const { full, wifi } = await inboxFile(name);
  if (wifi) {
    try {
      await fsp.rm(full, { force: true });
    } catch (e) {
      throw new Error(`Impossible de retirer « ${name} » (${fsReason(e)}).`);
    }
    return;
  }
  const doneDir = path.join(inboxDir(), INBOX_DONE_DIR);
  try {
    await fsp.mkdir(doneDir, { recursive: true });
    // Nom déjà pris dans « Traités » : « nom (2).ext », « nom (3).ext »…
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    let target = path.join(doneDir, name);
    for (let n = 2; await fsp.lstat(target).then(() => true, () => false); n++) target = path.join(doneDir, `${base} (${n})${ext}`);
    try {
      await fsp.rename(full, target);
    } catch (e) {
      if (!e || e.code !== 'EXDEV') throw e;
      await fsp.copyFile(full, target, fs.constants.COPYFILE_EXCL);
      await fsp.unlink(full);
    }
  } catch (e) {
    throw new Error(`Impossible de ranger « ${name} » dans « ${INBOX_DONE_DIR} » (${fsReason(e)}).`);
  }
});
dataHandle('marginalia:inboxReveal', async () => {
  const dir = inboxDir();
  try {
    await fsp.mkdir(path.join(dir, INBOX_DONE_DIR), { recursive: true });
  } catch (e) {
    throw new Error(`Impossible de créer le dossier de la Boîte de dépôt (${fsReason(e)}).`);
  }
  const err = await shell.openPath(dir);
  if (err) throw new Error(`Impossible d'ouvrir le dossier : ${err}`);
});

// ── Mac : autorisation « Accès complet au disque » (données de l'app Livres) ──
// macOS protège le dossier de Livres (conteneur com.apple.iBooksX). L'autorisation est liée à la
// signature de l'app : après chaque mise à jour, l'ancienne case cochée ne vaut plus pour la nouvelle
// version et il faut la retirer puis la remettre. On ne se fie donc qu'à un vrai essai de lecture.
//  - 'nobooks' : Livres n'a jamais servi sur ce Mac (rien à demander) ;
//  - 'granted' : lecture possible ; 'denied' : refusée par macOS.
async function diskAccessStatus() {
  // Tests : l'état est imposé (un refus de macOS ne se simule pas ailleurs).
  if (E2E && process.env.MARGINALIA_E2E_DISK_ACCESS) return process.env.MARGINALIA_E2E_DISK_ACCESS;
  if (!APPLE_BOOKS) return 'nobooks';
  const container = path.dirname(path.dirname(IBOOKSX_DOCS())); // …/Containers/com.apple.iBooksX
  const st = await fsp.stat(container).catch(() => null);
  if (!st) return 'nobooks';
  try {
    await fsp.readdir(AE_DIR());
    return 'granted';
  } catch (e) {
    if (isDenied(e)) return 'denied';
    // Dossier des annotations absent : on essaie le dossier des documents.
    try {
      await fsp.readdir(IBOOKSX_DOCS());
      return 'granted';
    } catch (e2) {
      return isDenied(e2) ? 'denied' : 'nobooks';
    }
  }
}
handle('marginalia:diskAccess', async () => ({ status: await diskAccessStatus() }));
handle('marginalia:openDiskAccessSettings', async () => {
  if (!IS_MAC) return false;
  // Réglages Système › Confidentialité et sécurité › Accès complet au disque (macOS 13 et suivants, et avant).
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
  return true;
});
handle('marginalia:revealApp', () => {
  // …/Marginalia.app/Contents/MacOS/Marginalia → …/Marginalia.app, montré dans le Finder (à glisser dans la liste).
  const exe = app.getPath('exe');
  const bundle = exe.includes('.app/') ? exe.slice(0, exe.indexOf('.app/') + 4) : exe;
  shell.showItemInFolder(bundle);
  return bundle;
});
handle('marginalia:relaunch', () => {
  // L'autorisation ne vaut qu'après un redémarrage de l'app ; les données sont écrites avant (before-quit).
  app.relaunch();
  app.quit();
});

// ── Mises à jour : la dernière Release publiée sur GitHub ──
// Vérification : une requête (lecture publique, sans cookie ni identifiant, sans aucune donnée de
// l'utilisateur), faite à la demande du rendu : au lancement si le réglage « Vérifier les mises à
// jour » est actif, ou par le bouton des réglages.
// Mise à jour automatique (Mac installé dans un dossier modifiable, Windows installé par
// l'installateur) : la Release porte un manifeste latest.json signé (Ed25519, clé publique dans
// electron/update-key.cjs). Le fichier de ce système est téléchargé en arrière-plan dans
// userData/updates/<version>/, vérifié (taille, SHA-256), puis installé au redémarrage demandé ou à
// la fermeture. Sans manifeste valide, ou ailleurs (Linux, version portable, développement) :
// l'app propose seulement d'ouvrir la page de téléchargement du site (voir electron/updater.cjs).
// Requêtes faites par Node (processus principal) : le blocage réseau de la session ne les voit pas ;
// ce sont les seules connexions sortantes de l'app.
const updater = require('./updater.cjs');
const UPDATE_URL = (E2E && process.env.MARGINALIA_UPDATE_URL) || 'https://api.github.com/repos/FavveyAxel/marginalia/releases/latest';
const DOWNLOAD_PAGE = 'https://marginalia-bice.vercel.app/#telecharger';
// Fichiers de la Release : seulement depuis le dépôt de Marginalia (puis les serveurs de fichiers de GitHub).
const RELEASE_ASSET_PREFIX = 'https://github.com/FavveyAxel/marginalia/releases/download/';
const UPDATE_PUBKEY = (E2E && process.env.MARGINALIA_E2E_UPDATE_PUBKEY) || require('./update-key.cjs');
const appVersion = () => (E2E && process.env.MARGINALIA_APP_VERSION) || app.getVersion();
const compareVersions = updater.compareVersions;
const updatesDir = () => path.join(userData(), 'updates');
// Tests (MARGINALIA_E2E=1) : serveur local admis, système simulé, installation remplacée par un journal.
const e2eUpdateUrl = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' && x.hostname === '127.0.0.1';
  } catch {
    return false;
  }
};
const updateUrlAllowed = (u) => updater.githubUrlAllowed(u) || (E2E && e2eUpdateUrl(u));
const assetUrlAllowed = (u) => (typeof u === 'string' && u.startsWith(RELEASE_ASSET_PREFIX)) || (E2E && e2eUpdateUrl(u));
const updatePlatform = () => (E2E && process.env.MARGINALIA_E2E_UPDATE_PLATFORM) || process.platform;
const updateArch = () => (E2E && process.env.MARGINALIA_E2E_UPDATE_ARCH) || process.arch;
const updateExe = () => (E2E && process.env.MARGINALIA_E2E_UPDATE_EXE) || app.getPath('exe');
const updateMacApp = () => (E2E && process.env.MARGINALIA_E2E_UPDATE_APP_PATH) || updater.macBundleFromExe(app.getPath('exe'));

function fetchJson(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? require('node:https') : require('node:http');
    const req = mod.get(url, { headers: { 'User-Agent': 'Marginalia', Accept: 'application/vnd.github+json' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > 1024 * 1024) req.destroy(new Error('réponse trop longue'));
        else chunks.push(c);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('délai dépassé')));
    req.on('error', reject);
  });
}

/** Ce Marginalia peut-il s'installer lui-même ? { ok, reason } (sans réseau). */
function updateSupport() {
  const plat = updatePlatform();
  const simulated = E2E && !!process.env.MARGINALIA_E2E_UPDATE_PLATFORM;
  if (plat !== 'darwin' && plat !== 'win32') return { ok: false, reason: 'La mise à jour automatique est proposée sur Mac et Windows.' };
  if (!app.isPackaged && !simulated) return { ok: false, reason: 'Version de développement : pas de mise à jour automatique.' };
  if (!updater.platformKey(plat, updateArch(), !simulated && app.runningUnderARM64Translation)) return { ok: false, reason: 'Pas de mise à jour automatique pour ce processeur.' };
  if (plat === 'win32') return updater.windowsInstallCheck({ exe: updateExe() });
  return updater.checkMacLocation(updateMacApp());
}

// État de la mise à jour automatique (un seul téléchargement à la fois).
const upd = {
  release: null, // { version, file: { name, sha256, size, url } } : manifeste vérifié
  status: 'idle', // idle | downloading | ready | error | installing
  received: 0,
  total: 0,
  file: null, // fichier vérifié, prêt à installer
  error: null,
  controller: null,
  installOnQuit: false, // réglage « Installer automatiquement », ou « Plus tard » choisi
  relaunch: false, // « Redémarrer pour mettre à jour »
  prepared: null, // Mac : app copiée et script écrit
};
// Jamais d'installation à la fermeture (Windows : l'installateur silencieux tournait encore quand on
// relançait l'app, qui semblait alors lente à s'ouvrir) : on télécharge quand on veut, puis on redémarre
// quand on veut (« Redémarrer pour mettre à jour »).
const quitInstall = () => false;
const updState = () => ({ status: upd.status, version: upd.release ? upd.release.version : null, received: upd.received, total: upd.total, error: upd.error, quitInstall: quitInstall() });
function updEmit(evt) {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:updateEvent', evt);
}
/** Installation précédente échouée pour cette version (on ne réessaie pas en boucle : page du site). */
const failedFile = () => path.join(updatesDir(), 'failed.json');
const installingFile = () => path.join(updatesDir(), 'installing.json');

/** Manifeste signé de la Release `r` pour ce système ; { ok, reason }. */
async function evaluateAutoUpdate(r, latest, current) {
  const sup = updateSupport();
  if (!sup.ok) return sup;
  const failed = await fsp.readFile(failedFile(), 'utf8').then(JSON.parse, () => null);
  if (failed && compareVersions(failed.version, latest) === 0)
    return { ok: false, reason: 'L’installation automatique de cette version a échoué : téléchargez-la depuis le site.' };
  const assets = Array.isArray(r.assets) ? r.assets : [];
  const url = (name) => {
    const a = assets.find((x) => x && x.name === name);
    return a && assetUrlAllowed(a.browser_download_url) ? a.browser_download_url : null;
  };
  const mUrl = url(updater.MANIFEST_NAME);
  if (!mUrl) return { ok: false, reason: 'Cette version ne propose pas de mise à jour automatique.' };
  const sUrl = url(updater.SIGNATURE_NAME);
  if (!sUrl) return { ok: false, reason: 'Manifeste de mise à jour non signé : mise à jour automatique refusée.' };
  const [mBytes, sBytes] = await Promise.all([
    updater.fetchBuffer(mUrl, { allowUrl: updateUrlAllowed, timeoutMs: 15000 }),
    updater.fetchBuffer(sUrl, { allowUrl: updateUrlAllowed, timeoutMs: 15000, limit: 1024 }),
  ]);
  const v = updater.verifyManifest(mBytes, sBytes.toString('utf8'), UPDATE_PUBKEY, { current, expectedVersion: latest });
  if (!v.ok) {
    diag('maj', 'manifeste refusé', v.code);
    return { ok: false, reason: v.reason };
  }
  if (updatePlatform() === 'darwin' && v.manifest.minMacOS) {
    const osv = String((E2E && process.env.MARGINALIA_E2E_MACOS_VERSION) || (process.getSystemVersion ? process.getSystemVersion() : '') || '');
    if (/^\d+(\.\d+)*$/.test(osv) && compareVersions(osv, v.manifest.minMacOS) < 0)
      return { ok: false, reason: `Cette version demande macOS ${v.manifest.minMacOS} ou plus récent.` };
  }
  const key = updater.platformKey(updatePlatform(), updateArch(), !(E2E && process.env.MARGINALIA_E2E_UPDATE_PLATFORM) && app.runningUnderARM64Translation);
  const f = updater.selectFile(v.manifest, key);
  const fUrl = f && url(f.name);
  if (!f || !fUrl) return { ok: false, reason: 'Pas de fichier de mise à jour pour ce système.' };
  const same = upd.release && upd.release.version === v.manifest.version && upd.release.file.sha256 === f.sha256;
  if (!same) {
    if (upd.controller) upd.controller.abort();
    Object.assign(upd, { release: { version: v.manifest.version, file: { ...f, url: fUrl } }, status: 'idle', received: 0, total: f.size, file: null, error: null, prepared: null });
  }
  return { ok: true };
}

handle('marginalia:appVersion', () => appVersion());
handle('marginalia:checkUpdate', async () => {
  const current = appVersion();
  // Tests de bout en bout : jamais de réseau, sauf vers le faux serveur fourni.
  if ((E2E && !process.env.MARGINALIA_UPDATE_URL) || SELF_TEST) return { current, latest: null, newer: false };
  try {
    const r = await fetchJson(UPDATE_URL);
    const latest = String((r && r.tag_name) || '').replace(/^v/i, '');
    if (!latest || r.draft || r.prerelease) return { current, latest: null, newer: false };
    const notes = typeof r.body === 'string' ? r.body.slice(0, 20000) : '';
    const newer = compareVersions(latest, current) > 0;
    let auto = null;
    if (newer) {
      auto = await evaluateAutoUpdate(r, latest, current).catch((e) => ({ ok: false, reason: `Manifeste de mise à jour inaccessible (${e && e.message}).` }));
    }
    diag('maj', 'vérification', { current, latest, newer, auto: auto && (auto.ok ? 'oui' : auto.reason) });
    return { current, latest, newer, notes, publishedAt: r.published_at || null, downloadUrl: DOWNLOAD_PAGE, auto };
  } catch (e) {
    diag('maj', 'vérification impossible', e && e.message);
    return { current, latest: null, newer: false, error: 'Impossible de joindre GitHub (pas de connexion ?).' };
  }
});
handle('marginalia:updateSupport', () => ({ ...updateSupport(), quitInstall: quitInstall() }));
handle('marginalia:updateState', () => updState());

/** Téléchargement en arrière-plan du fichier du manifeste vérifié (repris s'il a été interrompu). */
handle('marginalia:updateDownload', async () => {
  if (!upd.release) return { ok: false, error: 'Aucune mise à jour à télécharger.' };
  if (upd.status === 'downloading' || upd.status === 'ready' || upd.status === 'installing') return { ok: true, state: updState() };
  const { version, file } = upd.release;
  const ctrl = new AbortController();
  Object.assign(upd, { status: 'downloading', controller: ctrl, error: null, received: 0, total: file.size });
  updEmit({ type: 'progress', ...updState() });
  const dest = path.join(updatesDir(), version, file.name);
  updater
    .downloadFile({
      url: file.url,
      dest,
      size: file.size,
      sha256: file.sha256,
      signal: ctrl.signal,
      allowUrl: updateUrlAllowed,
      onProgress: (p) => {
        upd.received = p.received;
        updEmit({ type: 'progress', ...updState() });
      },
    })
    .then((r) => {
      if (upd.controller !== ctrl) return;
      Object.assign(upd, { status: 'ready', file: r.file, received: file.size, controller: null });
      diag('maj', 'téléchargée et vérifiée', { version, reprise: r.resumedFrom, deja: r.reused });
      updEmit({ type: 'ready', ...updState() });
    })
    .catch((e) => {
      if (upd.controller !== ctrl) return;
      upd.controller = null;
      if (e && e.name === 'AbortError') {
        upd.status = 'idle';
        diag('maj', 'téléchargement annulé');
        updEmit({ type: 'cancelled', ...updState() });
        return;
      }
      Object.assign(upd, { status: 'error', error: (e && e.message) || 'Téléchargement impossible.' });
      diag('maj', 'téléchargement impossible', e && (e.code || e.message));
      updEmit({ type: 'error', ...updState() });
    });
  return { ok: true, state: updState() };
});
/** Annule le téléchargement (`discard` : supprime aussi la partie déjà reçue). */
handle('marginalia:updateCancel', async (_e, discard) => {
  if (upd.controller) upd.controller.abort();
  if (discard && upd.release) await fsp.rm(path.join(updatesDir(), upd.release.version), { recursive: true, force: true }).catch(() => {});
  return updState();
});
handle('marginalia:updateInstallOnQuit', (_e, on) => {
  upd.installOnQuit = !!on && quitInstall();
  return upd.installOnQuit;
});

/** Contrôle final et préparation (Mac : copie de l'app) avant de quitter. */
async function prepareInstall(relaunch) {
  if (upd.status !== 'ready' || !upd.file || !upd.release) throw new updater.UpdateError('Aucune mise à jour prête.', 'etat');
  const sup = updateSupport();
  if (!sup.ok) throw new updater.UpdateError(sup.reason, 'emplacement');
  const { version, file } = upd.release;
  if (compareVersions(version, appVersion()) <= 0) throw new updater.UpdateError('Version pas plus récente : refusée.', 'version');
  // Le fichier a pu changer depuis le téléchargement : on le vérifie encore.
  if (!(await updater.verifyFile(upd.file, file))) {
    // Disparu (ou illisible) : retiré après coup, le plus souvent par un antivirus. Modifié : refusé.
    const gone = !(await fsp.stat(upd.file).catch(() => null));
    await fsp.rm(upd.file, { force: true }).catch(() => {});
    upd.status = 'error';
    if (gone) throw new updater.UpdateError(`Le fichier de mise à jour a disparu depuis son téléchargement. ${updater.AV_HINT}`, 'antivirus');
    throw new updater.UpdateError('Le fichier de mise à jour a changé depuis sa vérification : mise à jour refusée.', 'empreinte');
  }
  if (updatePlatform() === 'darwin' && (!upd.prepared || upd.prepared.relaunch !== relaunch)) {
    upd.prepared = await updater.prepareMac({ dmg: upd.file, appPath: updateMacApp(), version, workDir: updatesDir(), pid: process.pid, relaunch });
    upd.prepared.relaunch = relaunch;
  }
}

/** Lance l'installateur (Windows) ou le script de remplacement (Mac), détaché ; l'app quitte ensuite. */
function launchInstaller(relaunch) {
  const version = upd.release.version;
  let cmd, args;
  let verbatim = false;
  if (updatePlatform() === 'win32') ({ cmd, args, verbatim = false } = updater.windowsInstallCommand(upd.file, { relaunch, exe: updateExe() }));
  else {
    cmd = '/bin/sh';
    args = [upd.prepared.scriptPath];
  }
  fs.writeFileSync(installingFile(), JSON.stringify({ version, from: appVersion(), at: Date.now() }));
  diag('maj', 'installation lancée', { version, relaunch });
  // Tests : jamais d'installation réelle, la commande est écrite dans un journal.
  if (E2E && process.env.MARGINALIA_E2E_UPDATE_SPAWN_LOG) {
    fs.appendFileSync(process.env.MARGINALIA_E2E_UPDATE_SPAWN_LOG, JSON.stringify({ cmd, args, relaunch, version, script: upd.prepared ? upd.prepared.script : null }) + '\n');
    return;
  }
  if (E2E) return;
  const child = require('node:child_process').spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim });
  // Lancement refusé (antivirus, stratégie de l'entreprise) : sans cet écouteur, l'erreur faisait tomber
  // l'app pendant sa fermeture. Elle est notée : au prochain lancement, l'app propose le site.
  child.on('error', (e) => {
    diag('maj', 'installateur refusé par le système', e && (e.code || e.message));
    try {
      fs.writeFileSync(failedFile(), JSON.stringify({ version, at: Date.now(), raison: 'lancement' }));
    } catch {
      /* dossier inaccessible : le prochain lancement constatera l'échec */
    }
  });
  child.unref();
}

/** « Redémarrer pour mettre à jour » : contrôle, préparation, puis fermeture (données écrites avant). */
handle('marginalia:updateInstall', async () => {
  try {
    await prepareInstall(true);
  } catch (e) {
    diag('maj', 'installation refusée', e && (e.code || e.message));
    if (e && e.code === 'paquet') await recordFailed(upd.release && upd.release.version);
    return { ok: false, error: (e && e.message) || 'Installation impossible.' };
  }
  upd.relaunch = true;
  upd.status = 'installing';
  updEmit({ type: 'installing', ...updState() });
  setTimeout(() => app.quit(), 50);
  return { ok: true };
});

async function recordFailed(version) {
  if (!version) return;
  await fsp.mkdir(updatesDir(), { recursive: true }).catch(() => {});
  await fsp.writeFile(failedFile(), JSON.stringify({ version, at: Date.now() })).catch(() => {});
}

/** À la fermeture (après l'écriture des données) : installation demandée ou programmée. */
async function runPendingInstall() {
  if (!upd.release || !upd.file) return;
  const now = upd.relaunch;
  if (!now && !(upd.installOnQuit && upd.status === 'ready' && quitInstall())) return;
  if (!now) {
    // Fenêtres masquées pendant la préparation (Mac : quelques secondes de copie).
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.hide();
    upd.status = 'ready';
    try {
      await prepareInstall(false);
    } catch (e) {
      diag('maj', 'installation à la fermeture refusée', e && (e.code || e.message));
      if (e && e.code === 'paquet') await recordFailed(upd.release.version);
      return;
    }
  }
  try {
    launchInstaller(now);
  } catch (e) {
    diag('maj', 'lancement de l’installation impossible', e && e.message);
  }
}

/** Au démarrage : résultat d'une installation lancée par la session précédente, ménage du dossier. */
async function cleanUpdates() {
  const dir = updatesDir();
  const pending = await fsp.readFile(installingFile(), 'utf8').then(JSON.parse, () => null);
  if (pending) {
    await fsp.rm(installingFile(), { force: true });
    const result = await fsp.readFile(path.join(dir, 'install-result.txt'), 'utf8').catch(() => '');
    if (compareVersions(appVersion(), pending.version) >= 0) diag('maj', 'mise à jour installée', { version: pending.version, de: pending.from });
    else {
      // Toujours l'ancienne version : l'installation n'a pas abouti (on ne la retentera pas).
      diag('maj', 'mise à jour non installée', { version: pending.version, resultat: result.trim() });
      await recordFailed(pending.version);
    }
  }
  await fsp.rm(path.join(dir, 'install-result.txt'), { force: true }).catch(() => {});
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    const full = path.join(dir, name);
    if (/^\d+(\.\d+)*$/.test(name) && compareVersions(name, appVersion()) <= 0) await fsp.rm(full, { recursive: true, force: true }).catch(() => {});
    else if (name.startsWith('mnt-')) await fsp.rmdir(full).catch(() => {}); // point de montage vide laissé
  }
  const failed = await fsp.readFile(failedFile(), 'utf8').then(JSON.parse, () => null);
  if (failed && compareVersions(failed.version, appVersion()) <= 0) await fsp.rm(failedFile(), { force: true });
  // Mac : copie préparée mais jamais mise en place (fermeture interrompue), à côté de l'app.
  const appPath = updatePlatform() === 'darwin' ? updateMacApp() : null;
  if (appPath && !pending) {
    const base = path.basename(appPath, '.app');
    for (const name of await fsp.readdir(path.dirname(appPath)).catch(() => [])) {
      if (name.startsWith(`.${base}-maj-`) && name.endsWith('.app')) await fsp.rm(path.join(path.dirname(appPath), name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ── Réception par le Wi-Fi (voir electron/wifi.cjs) ──
const wifiReceiver = wifiKit.createReceiver({
  dir: wifiDir,
  // Nom déjà présent dans le dossier synchronisé : la boîte les mélange, on évite les doublons de nom.
  taken: (name) => inboxCloudOn && fs.existsSync(path.join(inboxDir(), name)),
  isLocked: () => isLocked(),
  pagePath: path.join(__dirname, 'wifi-page.html'),
  scanPagePath: path.join(__dirname, 'wifi-scan.html'),
  diag: (...a) => diag(...a),
  emit: (evt) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed()) continue;
      w.webContents.send('marginalia:wifi', evt);
      if (evt.type === 'received') w.webContents.send('marginalia:inboxChanged');
    }
  },
});
dataHandle('marginalia:wifiStart', async () => {
  try {
    return await wifiReceiver.start();
  } catch (e) {
    diag('wifi', 'ouverture', e && e.message);
    throw new Error(`Impossible d'ouvrir la réception par le Wi-Fi (${(e && e.code) || (e && e.message) || e}).`);
  }
});
dataHandle('marginalia:wifiInfo', () => wifiReceiver.info());
handle('marginalia:wifiStop', () => wifiReceiver.stop('closed'));
dataHandle('marginalia:wifiReport', (_e, name, result) => wifiReceiver.report(name, result));

// ── Livres papier : recherche d'éditions (voir electron/books-net.cjs) ──
// Réglage « Rechercher les livres papier sur Internet » (activé par défaut) : l'interface le transmet
// au lancement et à chaque changement ; désactivé, aucune requête ne part. Tests : jamais le vrai
// réseau, seulement le faux serveur local de MARGINALIA_E2E_BOOKS_BASE.
let paperOnline = true;
const paperTestBase = E2E ? process.env.MARGINALIA_E2E_BOOKS_BASE || '' : '';
const booksNet = booksNetKit.createBooksNet({
  enabled: () => paperOnline && (!E2E || !!paperTestBase),
  testBase: paperTestBase || undefined,
  diag: (...a) => diag(...a),
});
const paperText = (v, max) => String(v == null ? '' : v).slice(0, max);
handle('marginalia:paperOnline', (_e, on) => {
  paperOnline = on !== false;
  return paperOnline;
});
handle('marginalia:paperSearch', (_e, q) => booksNet.search(paperText(q, 300)));
handle('marginalia:paperIsbn', (_e, isbn) => booksNet.byIsbn(paperText(isbn, 40)));
handle('marginalia:paperCover', (_e, url) => booksNet.cover(paperText(url, 2000)));

// ── Vidéos : titre, miniature et sous-titres (voir electron/video-net.cjs) ──
// Réglage « Vidéos en ligne » (activé par défaut) : l'interface le transmet au lancement et à chaque
// changement ; désactivé, aucune requête ne part et le lecteur intégré n'est pas chargé. Tests :
// jamais le vrai réseau, seulement le faux serveur local de MARGINALIA_E2E_VIDEO_BASE.
let videoOnline = true;
const videoTestBase = E2E ? process.env.MARGINALIA_E2E_VIDEO_BASE || '' : '';
const videoNet = videoNetKit.createVideoNet({
  enabled: () => videoOnline && (!E2E || !!videoTestBase),
  testBase: videoTestBase || undefined,
  diag: (...a) => diag(...a),
});
const videoProvider = (v) => (['youtube', 'vimeo', 'dailymotion'].includes(v) ? v : '');
handle('marginalia:videoOnline', (_e, on) => {
  videoOnline = on !== false;
  return videoOnline;
});
handle('marginalia:videoMeta', (_e, provider, id) => videoNet.meta(videoProvider(provider), String(id || '').slice(0, 40)));
handle('marginalia:videoTranscript', (_e, provider, id, lang) => videoNet.transcript(videoProvider(provider), String(id || '').slice(0, 40), String(lang || 'fr').slice(0, 5)));
handle('marginalia:videoThumb', (_e, url) => videoNet.thumb(String(url || '').slice(0, 2000)));

/**
 * Lecteurs intégrés autorisés (réglage « Vidéos en ligne ») : la fenêtre de l'app reste coupée
 * d'Internet ; seules passent les requêtes du cadre (iframe) d'un lecteur, et de ce qu'il charge.
 */
const VIDEO_EMBED_HOSTS = new Set(['www.youtube-nocookie.com', 'player.vimeo.com', 'www.dailymotion.com', 'geo.dailymotion.com']);
const hostOf = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'wss:' ? x.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
};
function videoRequestAllowed(details) {
  if (!videoOnline || (E2E && !videoTestBase)) return false;
  if (!/^(https|wss):/i.test(details.url)) return false;
  if (details.resourceType === 'mainFrame') return false;
  if (details.resourceType === 'subFrame' && VIDEO_EMBED_HOSTS.has(hostOf(details.url))) return true;
  // Requête faite par le lecteur (ou un cadre qu'il contient) : jamais par la page de l'app.
  // Navigation d'un cadre : c'est son PARENT qui compte (le cadre affiche encore son ancienne adresse,
  // celle du lecteur : sinon la page de l'app pourrait l'envoyer vers n'importe quel site).
  let f = details.frame || null;
  if (details.resourceType === 'subFrame') f = f && f.parent;
  try {
    while (f && f.parent) {
      if (VIDEO_EMBED_HOSTS.has(hostOf(f.url))) return true;
      f = f.parent;
    }
  } catch {
    return false;
  }
  return false;
}

// ── Envoi vers le téléphone (export d'un écrit, chemin inverse du QR code) ──
const wifiSender = wifiKit.createSender({
  isLocked: () => isLocked(),
  pagePath: path.join(__dirname, 'wifi-send.html'),
  diag: (...a) => diag(...a),
  emit: (evt) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:send', evt);
  },
});
const SEND_MIME = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8', html: 'text/html; charset=utf-8', epub: 'application/epub+zip' };
dataHandle('marginalia:sendStart', async (_e, files) => {
  if (!Array.isArray(files) || !files.length || files.length > 10) throw new Error('Aucun document à envoyer.');
  const list = files.map((f) => {
    const kind = String((f && f.kind) || '').toLowerCase();
    if (!SEND_MIME[kind]) throw new Error('Format non pris en charge.');
    const data = toBuffer(f.data);
    if (!data.length || data.length > 200 * 1024 * 1024) throw new Error('Document vide ou trop volumineux.');
    const base = wifiKit.cleanName(String(f.name || ''), 'Écrit').base;
    return { name: `${base}.${kind}`, kind, mime: SEND_MIME[kind], label: String(f.label || kind.toUpperCase()).slice(0, 40), data };
  });
  try {
    return await wifiSender.start(list);
  } catch (e) {
    diag('wifi', 'envoi : ouverture', e && e.message);
    throw new Error(`Impossible d'ouvrir l'envoi par le Wi-Fi (${(e && e.code) || (e && e.message) || e}).`);
  }
});
handle('marginalia:sendStop', () => wifiSender.stop('closed'));

// ── Partage entre deux Marginalia par code de 12 caractères (voir electron/share-net.cjs) ──
// Le paquet est opaque ici (format : src/features/share). Événements 'marginalia:share' :
// { side: 'send', type: 'request' | 'request-closed' | 'attempt' | 'progress' | 'done' | 'stopped', … }
// et { side: 'receive', type: 'progress' | 'done', … }.
const shareEmit = (evt) => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:share', evt);
};
// Par Internet, en pair à pair (réglage « Partager et travailler à plusieurs par Internet ») : flux iroh,
// voir electron/collab-iroh.cjs ; sert à l'envoi d'une copie et au travail à plusieurs. Coupé dans les
// tests de bout en bout (sauf MARGINALIA_E2E_INTERNET=1) : ils n'ont pas accès à Internet. Tests par
// Internet : iroh en 127.0.0.1, annuaire dans un fichier (pas d'accès à n0).
const collabInternet = require('./collab-iroh.cjs').createInternet({
  diag: (...a) => diag(...a),
  ...(E2E && process.env.MARGINALIA_E2E_IROH_REGISTRY ? { local: true, registryFile: process.env.MARGINALIA_E2E_IROH_REGISTRY, dialMs: 4000 } : {}),
});
if (E2E && process.env.MARGINALIA_E2E_INTERNET !== '1') collabInternet.setEnabled(false);
// Tests de bout en bout : ports imposés (base, base + 1 : envoi HTTP et découverte ; base + 2, base + 3 :
// travail à plusieurs), pour ne pas croiser une autre série de tests lancée en même temps sur la machine.
const e2ePorts = E2E && Number(process.env.MARGINALIA_E2E_NET_PORTS) > 0 ? Number(process.env.MARGINALIA_E2E_NET_PORTS) : 0;
const shareSender = shareNet.createShareSender({
  isLocked: () => isLocked(),
  diag: (...a) => diag(...a),
  emit: (evt) => shareEmit({ side: 'send', ...evt }),
  internet: collabInternet,
  ...(e2ePorts ? { port: e2ePorts, udpPort: e2ePorts + 1 } : {}),
});
const shareReceiver = shareNet.createShareReceiver({
  diag: (...a) => diag(...a),
  internet: collabInternet,
  ...(e2ePorts ? { udpPort: e2ePorts + 1 } : {}),
  ...(E2E && process.env.MARGINALIA_E2E_COLLAB_NO_LAN === '1' ? { targets: () => [], discoverMs: 300 } : {}),
});
const shareMessage = (e) => (e && e.code && typeof e.message === 'string' ? e.message : `Partage impossible (${(e && e.code) || (e && e.message) || e}).`);
dataHandle('marginalia:shareSendStart', async (_e, bytes, meta) => {
  // Vue sans copie sur les octets reçus du rendu (jusqu'à 2 Go).
  const data = ArrayBuffer.isView(bytes) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : toBuffer(bytes || new Uint8Array(0));
  if (!data.length) throw new Error('Rien à envoyer.');
  if (data.length > shareNet.MAX_BYTES) throw new Error('Envoi trop volumineux (2 Go au plus).');
  try {
    return await shareSender.start({ bytes: data, meta: meta && typeof meta === 'object' ? meta : {} });
  } catch (e) {
    diag('partage', 'envoi : ouverture', e && e.message);
    throw new Error(shareMessage(e));
  }
});
handle('marginalia:shareSendStop', () => shareSender.stop('closed'));
dataHandle('marginalia:shareSendAccept', () => shareSender.accept());
handle('marginalia:shareSendReject', () => shareSender.reject());
dataHandle('marginalia:shareFind', async (_e, code, manualAddress) => {
  try {
    return await shareReceiver.findShare(String(code ?? ''), { manualAddress: manualAddress ? String(manualAddress) : undefined });
  } catch (e) {
    diag('partage', 'recherche', e && (e.code || e.message));
    throw new Error(shareMessage(e));
  }
});
dataHandle('marginalia:shareReceive', async (_e, id) => {
  try {
    const bytes = await shareReceiver.receiveShare(String(id ?? ''), { onProgress: (done, total) => shareEmit({ side: 'receive', type: 'progress', done, total }) });
    shareEmit({ side: 'receive', type: 'done', size: bytes.length });
    return bytes;
  } catch (e) {
    diag('partage', 'réception', e && (e.code || e.message));
    throw new Error(shareMessage(e));
  }
});

// ── Travailler à plusieurs : session en direct sur le réseau local (voir electron/collab-net.cjs) ──
// L'hôte relaie des octets opaques entre les participants (6 personnes au plus) ; le rendu les lit
// (src/features/collab). Événements 'marginalia:collab' : { side: 'host' | 'guest', type, … }.
const collabNet = require('./collab-net.cjs');
const collabEmit = (evt) => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('marginalia:collab', evt);
};
const collabHost = collabNet.createCollabHost({
  isLocked: () => isLocked(),
  diag: (...a) => diag(...a),
  emit: (evt) => collabEmit({ side: 'host', ...evt }),
  internet: collabInternet,
  ...(e2ePorts ? { port: e2ePorts + 2, udpPort: e2ePorts + 3 } : {}),
});
const collabGuest = collabNet.createCollabGuest({
  diag: (...a) => diag(...a),
  emit: (evt) => collabEmit({ side: 'guest', ...evt }),
  internet: collabInternet,
  ...(e2ePorts ? { udpPort: e2ePorts + 3 } : {}),
  // Tests : pas de réseau local commun (on ne trouve l'hôte que par Internet).
  ...(E2E && process.env.MARGINALIA_E2E_COLLAB_NO_LAN === '1' ? { targets: () => [], discoverMs: 300 } : {}),
});
// Réglage du rendu (true / false) ; sans argument : l'état. supported : module natif présent (pas sur Mac Intel).
handle('marginalia:collabInternet', (_e, on) => {
  if (typeof on === 'boolean' && !(E2E && process.env.MARGINALIA_E2E_INTERNET !== '1')) collabInternet.setEnabled(on);
  return { supported: collabInternet.supported(), enabled: collabInternet.available() };
});
handle('marginalia:collabWaitLeft', () => collabGuest.waitLeft());
const collabMessage = (e) => (e && e.code && typeof e.message === 'string' ? e.message : `Session impossible (${(e && e.code) || (e && e.message) || e}).`);
const collabBytes = (b) => (ArrayBuffer.isView(b) ? Buffer.from(b.buffer, b.byteOffset, b.byteLength) : toBuffer(b || new Uint8Array(0)));
dataHandle('marginalia:collabHostStart', async (_e, meta, profile) => {
  collabGuest.leave();
  try {
    const p = profile && typeof profile === 'object' ? profile : {};
    return await collabHost.start({ meta: meta && typeof meta === 'object' ? meta : {}, profile: p, maxPeople: Number(p.maxPeople) || undefined, perm: p.perm && typeof p.perm === 'object' ? p.perm : undefined });
  } catch (e) {
    diag('collab', 'ouverture', e && e.message);
    throw new Error(collabMessage(e));
  }
});
handle('marginalia:collabHostStop', () => collabHost.stop('closed'));
handle('marginalia:collabHostInfo', () => collabHost.info());
dataHandle('marginalia:collabHostAccept', (_e, reqId) => collabHost.accept(String(reqId ?? '')));
handle('marginalia:collabHostReject', (_e, reqId) => collabHost.reject(String(reqId ?? '')));
handle('marginalia:collabHostRemove', (_e, mid) => collabHost.remove(String(mid ?? '')));
dataHandle('marginalia:collabHostNewCode', () => collabHost.newCode());
handle('marginalia:collabHostSetMax', (_e, n) => collabHost.setMax(Number(n)));
handle('marginalia:collabHostSetPerm', (_e, p) => collabHost.setPerm(p && typeof p === 'object' ? p : null));
dataHandle('marginalia:collabFind', async (_e, code, manualAddress, profile) => {
  try {
    return await collabGuest.find(String(code ?? ''), { manualAddress: manualAddress ? String(manualAddress) : undefined, profile: profile && typeof profile === 'object' ? profile : {} });
  } catch (e) {
    diag('collab', 'recherche', e && (e.code || e.message));
    throw new Error(collabMessage(e));
  }
});
dataHandle('marginalia:collabJoin', async (_e, ticket) => {
  if (collabHost.isOpen()) collabHost.stop('closed');
  try {
    return await collabGuest.join(String(ticket ?? ''));
  } catch (e) {
    diag('collab', 'rejoindre', e && (e.code || e.message));
    throw new Error(collabMessage(e));
  }
});
handle('marginalia:collabLeave', () => collabGuest.leave());
dataHandle('marginalia:collabSend', (_e, to, bytes) => {
  const target = typeof to === 'string' ? to : 'all';
  return collabHost.isOpen() ? collabHost.send(target, collabBytes(bytes)) > 0 : collabGuest.send(target, collabBytes(bytes));
});
// Tests seulement : coupe le lien d'un invité sans prévenir et bloque la reconnexion `ms` millisecondes.
handle('marginalia:collabCut', (_e, ms) => (process.env.MARGINALIA_E2E === '1' ? collabGuest.cut(Number(ms) || 0) : false));

handle('marginalia:listFonts', async () => {
  if (fontCache) return fontCache;
  const { execFile } = require('child_process');
  const run = (cmd, args, timeout) =>
    new Promise((resolve) => execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, out) => resolve(err ? '' : String(out))));
  let families = [];
  if (IS_MAC) {
    const jxa = "ObjC.import('AppKit'); JSON.stringify(ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies))";
    try { families = JSON.parse((await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], 15000)) || '[]'); } catch { families = []; }
    if (!families.length) {
      try {
        const data = JSON.parse((await run('/usr/sbin/system_profiler', ['SPFontsDataType', '-json'], 60000)) || '{}');
        const set = new Set();
        for (const f of data.SPFontsDataType || []) for (const t of f.typefaces || []) if (t.family) set.add(t.family);
        families = [...set];
      } catch { families = []; }
    }
  } else if (IS_WIN) {
    // Lecture directe des fichiers de polices : pas de PowerShell (signalé par les antivirus).
    families = await fontNames.familiesInDirs(fontNames.windowsFontDirs());
  } else {
    const out = await run('fc-list', [':', 'family'], 15000);
    families = [...new Set(out.split('\n').map((l) => l.split(',')[0].trim()).filter(Boolean))];
  }
  families = [...new Set(families.filter((f) => typeof f === 'string' && f && !f.startsWith('.')))];
  if (families.length) fontCache = families;
  return families;
});

dataHandle('marginalia:saveBinary', async (_e, defaultName, data, format) => {
  const filter = SAVE_FILTERS[format] || SAVE_FILTERS.txt;
  const r = await dialog.showSaveDialog(parentWindow(), {
    defaultPath: path.join(app.getPath('documents'), safeDefaultName(defaultName)),
    filters: [filter],
  });
  if (r.canceled || !r.filePath) return null;
  await writeAtomic(r.filePath, toBuffer(data));
  return r.filePath;
});

// ── HTML → PDF (A4) ──────────────────────────────────────────
// Le document n'exécute aucun script (CSP script-src 'none', injectée ici) ; JavaScript reste activé
// dans la fenêtre pour que le processus principal puisse attendre le chargement des polices
// (document.fonts.ready) avant d'imprimer : sans cela, une police embarquée (Literata en data:)
// pourrait ne pas être encore décodée et le PDF partirait avec la police de repli.
const PRINT_CSP = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'">`;
function withPrintCsp(html) {
  // Tout en tête (juste après le doctype, qui doit rester premier) : une meta CSP ne couvre que ce qui la
  // suit, donc aucun élément du document ne peut la précéder.
  const s = String(html);
  const m = /^\s*<!doctype[^>]*>/i.exec(s);
  return m ? m[0] + PRINT_CSP + s.slice(m[0].length) : PRINT_CSP + s;
}

/**
 * Document prêt à imprimer dans une fenêtre cachée, sans réseau ni script : sert à l'export PDF ET à
 * l'impression, qui partagent ainsi exactement le même rendu (même HTML, mêmes polices, même format de
 * page, mêmes marges). `offscreen` pour le PDF ; une vraie fenêtre (cachée) pour le dialogue d'impression.
 */
async function withPrintWindow(html, { offscreen }, fn) {
  // Dossier privé (0700) et fichier lisible par le seul utilisateur : le dossier temporaire est partagé.
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'marginalia-print-'));
  const tmpFile = path.join(tmpDir, 'document.html');
  await fsp.writeFile(tmpFile, withPrintCsp(html), { encoding: 'utf8', mode: 0o600 });
  const partition = `print-${crypto.randomBytes(6).toString('hex')}`; // session éphémère (en mémoire)
  const ses = session.fromPartition(partition);
  const fileUrl = pathToFileURL(tmpFile).toString();
  // Aucun réseau : seuls le document lui-même et les data:/blob: sont autorisés.
  ses.webRequest.onBeforeRequest((details, cb) => {
    const u = details.url;
    cb({ cancel: !(u === fileUrl || u.startsWith('data:') || u.startsWith('blob:')) });
  });
  const win = new BrowserWindow({
    show: false,
    width: 794,
    height: 1123,
    webPreferences: {
      offscreen: !!offscreen,
      javascript: true, // scripts du document bloqués par la CSP ; sert à attendre les polices
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      session: ses,
    },
  });
  try {
    win.webContents.on('will-navigate', (ev) => ev.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await win.loadURL(fileUrl);
    // Polices (data:) chargées et décodées avant l'impression ; plafond de 5 s par sécurité.
    await Promise.race([
      win.webContents.executeJavaScript('document.fonts.ready.then(() => document.fonts.status)', true).catch(() => null),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
    await new Promise((r) => setTimeout(r, 150)); // laisse les images data: se décoder
    // Pages de l'éditeur (export « tel qu'à l'écran ») : chaque page porte déjà ses marges → aucune marge ajoutée.
    const fullBleed = /class="mgl-print-pages"/.test(html);
    return await fn(win, fullBleed);
  } finally {
    if (!win.isDestroyed()) win.destroy();
    fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    ses.clearStorageData().catch(() => {});
  }
}
// preferCSSPageSize : le format du document (@page size) l'emporte ; A4 sinon.
const pdfOptions = (fullBleed) => ({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true, ...(fullBleed ? { margins: { top: 0, bottom: 0, left: 0, right: 0 } } : {}) });

dataHandle('marginalia:printToPdf', async (_e, html) =>
  withPrintWindow(html, { offscreen: true }, async (win, fullBleed) => {
    const pdf = await win.webContents.printToPDF(pdfOptions(fullBleed));
    return new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
  }),
);

// Impression directe : même document et mêmes réglages que l'export PDF, puis le dialogue
// d'impression du système (choix de l'imprimante, des pages, du nombre de copies).
// Format : celui du document (@page size, respecté par l'impression) ; pages de l'éditeur sans marge
// ajoutée, comme le PDF ; aucune mise à l'échelle par défaut.
// Tests (MARGINALIA_E2E) : pas de dialogue ; le PDF que produirait l'impression est rendu au test.
handle('marginalia:printDocument', async (_e, html) =>
  withPrintWindow(String(html ?? ''), { offscreen: false }, async (win, fullBleed) => {
    if (E2E && process.env.MARGINALIA_E2E_PRINT_DIR) {
      const pdf = await win.webContents.printToPDF(pdfOptions(fullBleed));
      const out = path.join(process.env.MARGINALIA_E2E_PRINT_DIR, `impression-${Date.now()}.pdf`);
      await fsp.writeFile(out, pdf);
      return { ok: true, e2e: out, fullBleed };
    }
    return await new Promise((resolve) =>
      win.webContents.print(
        { silent: false, printBackground: true, scaleFactor: 100, ...(fullBleed ? { margins: { marginType: 'none' } } : {}) },
        (success, reason) => resolve({ ok: !!success, reason: success ? null : String(reason || '') }),
      ),
    );
  }),
);

// ── Fichiers ouverts depuis le Finder ou l'Explorateur ───────
let mainWindow = null;
let rendererReady = false;
const pendingOpen = [];

const isAccepted = (f) => ACCEPTED_OPEN.includes(path.extname(f).slice(1).toLowerCase());

async function deliverOpenFiles() {
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReady || !pendingOpen.length) return;
  const paths = pendingOpen.splice(0, pendingOpen.length);
  const files = [];
  for (const p of paths) {
    try {
      files.push(await readPicked(p));
    } catch (e) {
      console.warn('Lecture impossible :', p, e.message);
    }
  }
  if (files.length) mainWindow.webContents.send('marginalia:open-files', files);
}

function queueOpen(paths) {
  const ok = paths.filter((p) => typeof p === 'string' && isAccepted(p) && fs.existsSync(p));
  if (!ok.length) return;
  pendingOpen.push(...ok);
  if (app.isReady() && !mainWindow) createWindow();
  deliverOpenFiles();
}

ipcMain.on('marginalia:open-files-ready', (event) => {
  if (!trusted(event)) return;
  rendererReady = true;
  deliverOpenFiles();
});

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  queueOpen([filePath]);
});

// Windows / Linux : double-clic sur un fichier alors que l'app tourne → nouvelle instance refusée
// (instance unique) ; ses arguments arrivent ici. queueOpen ne garde que les fichiers acceptés
// existants (les options ajoutées par Chromium sont ignorées).
app.on('second-instance', (_e, argv) => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  queueOpen(argv.slice(1).filter((a) => !a.startsWith('-')));
});

// ── Fenêtre ──────────────────────────────────────────────────
/**
 * Adresse à confier au navigateur ou à la messagerie, nettoyée ; null si refusée. Seuls http(s) et
 * mailto passent. Pour mailto, seuls to, cc, bcc, subject et body sont gardés : certains logiciels de
 * messagerie joignent un fichier local demandé par « attach= » (lien piégé dans un document).
 */
function safeExternalUrl(url) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch {
    return null;
  }
  if (u.protocol === 'http:' || u.protocol === 'https:') return u.username || u.password ? null : u.toString();
  if (u.protocol !== 'mailto:') return null;
  const keep = new URLSearchParams();
  for (const [k, v] of u.searchParams) if (['to', 'cc', 'bcc', 'subject', 'body'].includes(k.toLowerCase())) keep.append(k.toLowerCase(), v);
  const q = keep.toString();
  return `mailto:${u.pathname}${q ? `?${q}` : ''}`;
}
// Ouvertures externes : quelques-unes à la suite au plus (une page piégée ne lance pas le navigateur en boucle).
const externalOpens = [];
function openExternalSafe(url) {
  const safe = safeExternalUrl(url);
  if (!safe) return;
  const now = Date.now();
  while (externalOpens.length && now - externalOpens[0] > 10000) externalOpens.shift();
  if (externalOpens.length >= 5) return diag('lien', 'ouverture externe ignorée (trop rapprochée)');
  externalOpens.push(now);
  shell.openExternal(safe).catch(() => {});
}

// Diagnostic du redimensionnement : chaque changement de taille ou d'état de la fenêtre est consigné
// (journal local, jamais envoyé), avec la cause probable côté interface (voir src/lib/diagnostics.ts).
function watchWindow(win) {
  const state = (ev, extra) => {
    if (win.isDestroyed()) return;
    let wa = null;
    try { wa = screen.getDisplayMatching(win.getBounds()).workArea; } catch { /* écran inconnu */ }
    diag('fenetre', ev, { bounds: win.getBounds(), normal: win.getNormalBounds(), max: win.isMaximized(), full: win.isFullScreen(), simpleFull: win.isSimpleFullScreen?.(), zoom: win.webContents.getZoomFactor(), workArea: wa, ...extra });
  };
  let lastResize = 0;
  win.on('resize', () => {
    const now = Date.now();
    if (now - lastResize > 250) state('resize');
    lastResize = now;
  });
  win.on('will-resize', (_e, nb, det) => state('will-resize', { newBounds: nb, edge: det && det.edge }));
  for (const ev of ['resized', 'moved', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore', 'minimize', 'show', 'hide', 'swipe', 'rotate-gesture'])
    win.on(ev, () => state(ev));
  win.webContents.on('zoom-changed', (_e, dir) => state('zoom-changed', { dir }));
  win.webContents.on('unresponsive', () => state('renderer-ne-repond-plus'));
  win.webContents.on('responsive', () => state('renderer-repond'));
  win.webContents.on('render-process-gone', (_e, d) => state('renderer-perdu', d));
  win.once('ready-to-show', () => state('demarrage', { version: app.getVersion(), os: process.getSystemVersion?.() }));
}

/** Barre de titre : pastilles intégrées sur Mac ; boutons de fenêtre superposés (couleurs du thème) ailleurs. */
function titleBarOptions() {
  if (IS_MAC) return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 } };
  return { titleBarStyle: 'hidden', titleBarOverlay: overlayFor(nativeTheme.shouldUseDarkColors), autoHideMenuBar: true };
}

function createWindow() {
  rendererReady = false;
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1000,
    minHeight: 680,
    show: false,
    title: 'Marginalia',
    ...titleBarOptions(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121110' : '#efebe3',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Correcteur natif de Chromium : macOS uniquement (API du système). Ailleurs, il téléchargerait
      // des dictionnaires Hunspell sur Internet ; l'éditeur a son propre correcteur hors ligne.
      spellcheck: IS_MAC,
      // Lu par le preload : fonctions propres à macOS (app Livres).
      additionalArguments: APPLE_BOOKS ? ['--mg-apple-books=1'] : [],
      webviewTag: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
    },
  });
  mainWindow = win;
  const wcId = win.webContents.id;
  watchWindow(win);
  // Affichage : à « ready-to-show », que Windows n'envoie pas toujours (barre de titre superposée, lancement
  // à froid) ; sinon à la fin du chargement, au plus tard après 4 s. Sans cela, la fenêtre restait cachée
  // jusqu'à un second clic sur l'icône.
  let revealed = false;
  const reveal = (why) => {
    if (revealed || win.isDestroyed()) return;
    revealed = true;
    if (why !== 'ready-to-show') diag('fenetre', 'affichee', why);
    win.show();
    // Relancée par la mise à jour : Windows la laisse souvent derrière les autres fenêtres.
    if (RELAUNCHED && !IS_MAC) {
      win.setAlwaysOnTop(true);
      win.focus();
      setTimeout(() => !win.isDestroyed() && win.setAlwaysOnTop(false), 600);
    }
  };
  // Tests : MARGINALIA_E2E_NO_READY_TO_SHOW=1 simule un Windows qui n'envoie pas « ready-to-show ».
  if (!(E2E && process.env.MARGINALIA_E2E_NO_READY_TO_SHOW === '1')) win.once('ready-to-show', () => reveal('ready-to-show'));
  win.webContents.once('did-finish-load', () => setTimeout(() => reveal('chargee'), 500));
  setTimeout(() => reveal('delai'), 4000).unref?.();
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    rendererReady = false;
    noticesReady = false;
    flushReady.delete(wcId);
  });
  // Un rechargement ou une nouvelle page repasse par onOpenFiles : on réarme.
  win.webContents.on('did-start-navigation', (_e, _url, inPlace, isMainFrame) => {
    if (isMainFrame) rendererReady = false;
    if (isMainFrame && !inPlace) {
      noticesReady = false;
      flushReady.delete(wcId);
    }
  });

  // Fermeture : le rendu écrit d'abord ses modifications en attente, puis on attend la file d'écriture.
  let closeReady = false;
  win.on('close', (event) => {
    if (closeReady || quitReady) return; // quitter : déjà vidé dans before-quit
    event.preventDefault();
    if (win.__mgClosing) return;
    win.__mgClosing = true;
    flushRenderer(win)
      .then(() => waitSaves())
      .catch((e) => diag('base', 'fermeture', e && e.message))
      .finally(() => {
        closeReady = true;
        if (!win.isDestroyed()) win.close();
      });
  });
  // Windows : arrêt, redémarrage ou fermeture de session. Ni « close » ni before-quit n'arrivent alors
  // (le système termine le processus) : le rendu écrit tout de suite ce qui attend, position de lecture
  // comprise (sinon espacée de 20 s), dès que le système annonce la fin de session.
  let sessionEnding = null;
  const onSessionEnd = () => {
    sessionEnding ||= flushRenderer(win)
      .then(() => waitSaves())
      .catch((e) => diag('base', 'fin de session', e && e.message))
      .finally(() => (sessionEnding = null));
  };
  win.on('query-session-end', onSessionEnd);
  win.on('session-end', onSessionEnd);

  // Plantage du rendu : la base est sur le disque ; on propose de recharger la fenêtre.
  win.webContents.on('render-process-gone', async (_e, details) => {
    flushReady.delete(wcId);
    noticesReady = false;
    if (win.isDestroyed() || appQuitting || details.reason === 'clean-exit') return;
    // Rendu terminé exprès (verrouillage, voir freshRenderer) : rien à signaler.
    if (win.__mgFreshKill) {
      win.__mgFreshKill = false;
      return;
    }
    if (win.__mgReloadAfterKill) {
      win.__mgReloadAfterKill = false;
      diag('fenetre', 'rechargement apres blocage');
      win.webContents.reload();
      return;
    }
    diag('fenetre', 'plantage du rendu', details);
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Marginalia',
      message: 'La fenêtre de Marginalia s’est arrêtée de manière inattendue.',
      detail:
        'Vos données enregistrées sont intactes sur le disque. Rechargez la fenêtre pour reprendre ' +
        '(seules les modifications des toutes dernières secondes ont pu être perdues).',
      buttons: ['Recharger', 'Fermer la fenêtre'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (win.isDestroyed()) return;
    diag('fenetre', 'plantage : choix', r.response === 0 ? 'recharger' : 'fermer');
    if (r.response === 0) {
      win.webContents.reload();
      notify('La fenêtre a été rechargée après un incident. Vos données sont intactes.', 'info');
    } else {
      closeReady = true;
      win.destroy();
    }
  });
  // Interface figée : attendre ou recharger (la boîte se ferme seule si l'interface repart).
  let hang = null;
  win.webContents.on('unresponsive', async () => {
    if (hang || appQuitting || win.isDestroyed()) return;
    hang = new AbortController();
    const r = await dialog
      .showMessageBox(win, {
        type: 'warning',
        title: 'Marginalia',
        message: 'Marginalia ne répond plus.',
        detail: 'Vous pouvez attendre ou recharger la fenêtre. Vos données enregistrées sont sur le disque.',
        buttons: ['Attendre', 'Recharger la fenêtre'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal: hang.signal,
      })
      .catch(() => ({ response: 0 }));
    hang = null;
    if (r.response !== 1 || win.isDestroyed()) return;
    diag('fenetre', 'blocage : rechargement demande');
    win.__mgReloadAfterKill = true;
    win.webContents.forcefullyCrashRenderer();
  });
  win.webContents.on('responsive', () => {
    if (hang) hang.abort();
  });

  // Navigation bloquée ; les liens externes s'ouvrent dans le navigateur.
  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return;
    event.preventDefault();
    openExternalSafe(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  // Pas d'échappée réseau par WebRTC (STUN/TURN), que le filtre des requêtes ne voit pas.
  try {
    win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  } catch {
    /* API absente */
  }

  win.loadURL(appPageUrl());
  return win;
}

/** Adresse de l'interface ; `route` : itinéraire où reprendre (JSON, identifiants seulement). */
function appPageUrl(route) {
  // Tests de bout en bout (MARGINALIA_E2E=1) : le rendu expose son store (window.__store).
  const q = new URLSearchParams();
  if (process.env.MARGINALIA_E2E === '1') q.set('e2e', '1');
  if (route) q.set('route', route);
  const qs = q.toString();
  if (DEV_URL) return qs ? `${DEV_URL}${DEV_URL.includes('?') ? '&' : '?'}${qs}` : DEV_URL;
  return `${APP_ORIGIN}/index.html${qs ? '?' + qs : ''}`;
}

/**
 * Verrouillage : le rendu repart dans un PROCESSUS NEUF, et l'ancien se termine. Une chaîne JavaScript ne
 * s'efface pas ; seul un processus qui meurt rend sa mémoire. Un simple rechargement garderait le même
 * processus (et ce qu'il a tenu : contenu des espaces, mot de passe saisi).
 * Moyen : deux navigations — vers une page vide d'un autre site (data:), puis vers l'interface. Chromium
 * isole chaque site dans son processus : l'ancien processus du rendu, qui n'héberge plus rien, se termine.
 * Même fenêtre (taille, position, plein écran conservés). Vérifié : si le processus n'a pas changé, le
 * rendu est terminé de force puis rechargé (ce qui, d'après la documentation d'Electron, ouvre un
 * processus neuf) ; si l'ancien processus survit, il est tué (il n'héberge plus aucune page).
 */
async function freshRenderer(win, why, { route = null } = {}) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  const before = wc.getOSProcessId();
  const bg = nativeTheme.shouldUseDarkColors ? '#121110' : '#efebe3';
  diag('fenetre', 'rendu neuf', why);
  try {
    await wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html style="background:${bg}"><head><title>Marginalia</title></head></html>`));
  } catch (e) {
    diag('fenetre', 'page intermédiaire', e && e.message);
  }
  if (win.isDestroyed()) return;
  const url = appPageUrl(route);
  try {
    await wc.loadURL(url);
  } catch (e) {
    diag('fenetre', 'rechargement de l’interface', e && e.message);
  }
  if (win.isDestroyed()) return;
  if (before > 0 && wc.getOSProcessId() === before) {
    diag('fenetre', 'rendu neuf : même processus, arrêt forcé');
    win.__mgFreshKill = true;
    wc.forcefullyCrashRenderer();
    wc.reload();
  }
  try {
    wc.navigationHistory.clear();
  } catch {
    /* API absente */
  }
  // L'ancien processus doit disparaître : attendu un instant, puis terminé s'il n'héberge plus rien.
  if (before > 0) {
    for (let i = 0; i < 30; i++) {
      if (!app.getAppMetrics().some((m) => m.pid === before)) return;
      await sleep(100);
    }
    if (!webContents.getAllWebContents().some((w) => !w.isDestroyed() && w.getOSProcessId() === before)) {
      diag('fenetre', 'ancien rendu encore là : terminé');
      try {
        process.kill(before, 'SIGKILL');
      } catch {
        /* déjà parti */
      }
    }
  }
}

// ── Protocole app:// (sert dist/) ────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.gz': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ftl': 'text/plain; charset=utf-8',
};

// Même politique que la balise <meta> de index.html, plus ce qu'une balise ne sait pas dire.
const APP_CSP =
  "default-src 'self' blob: data:; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline' blob:; font-src 'self' data: blob:; " +
  "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; " +
  'frame-src \'self\' https://www.youtube-nocookie.com https://player.vimeo.com https://www.dailymotion.com https://geo.dailymotion.com; ' +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
function registerAppProtocol() {
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'marginalia') return new Response('Introuvable', { status: 404 });
      let rel = decodeURIComponent(url.pathname);
      if (rel.includes('\0')) return new Response('Interdit', { status: 403 });
      if (rel === '/' || rel === '') rel = '/index.html';
      const file = path.normalize(path.join(DIST_DIR, rel));
      if (!isInside(file, DIST_DIR)) return new Response('Interdit', { status: 403 });
      const stat = await fsp.stat(file).catch(() => null);
      if (!stat || !stat.isFile()) return new Response('Introuvable', { status: 404 });
      const res = await net.fetch(pathToFileURL(file).toString(), { bypassCustomProtocolHandlers: true });
      const headers = new Headers(res.headers);
      const type = MIME[path.extname(file).toLowerCase()];
      if (type) headers.set('Content-Type', type);
      // Pas de préchargement DNS des liens de la page (les balises dns-prefetch sont coupées par le
      // réglage de Blink posé au démarrage).
      headers.set('X-DNS-Prefetch-Control', 'off');
      headers.set('X-Content-Type-Options', 'nosniff');
      // La politique de sécurité de la page, en en-tête aussi (celle de index.html reste) : une balise
      // <meta> ne peut pas tout exprimer, et l'en-tête s'applique avant toute lecture du document.
      if (/\.html?$/i.test(file)) headers.set('Content-Security-Policy', APP_CSP);
      return new Response(res.body, { status: res.status, headers });
    } catch (e) {
      console.error('app://', request.url, e);
      return new Response('Erreur', { status: 500 });
    }
  });
}

// ── Sauvegarde complète (.zip) et restauration ───────────────
// Contenu : manifest.json, db.json (instantané pris dans la file d'écriture) et library/**.
// macOS : outils système `zip` et `ditto` (ZIP64, gros volumes) ; ailleurs : écriture et lecture
// intégrées (electron/backup.cjs). MARGINALIA_SYSTEM_ZIP=1 force les outils système (tests Linux).
const SYSTEM_ZIP = IS_MAC || process.env.MARGINALIA_SYSTEM_ZIP === '1';
let backupBusy = false;
function execTool(cmd, args, cwd) {
  return new Promise((resolve, reject) =>
    require('node:child_process').execFile(cmd, args, { cwd, timeout: 30 * 60000, maxBuffer: 16 * 1024 * 1024 }, (err, _out, errOut) =>
      err ? reject(new Error(String(errOut || err.message).trim())) : resolve(),
    ),
  );
}
const zipBin = () => (IS_MAC ? '/usr/bin/zip' : 'zip');

async function exportFullBackup() {
  if (backupBusy) return;
  if (isLocked()) throw new Error('Déverrouillez Marginalia avant d’exporter une sauvegarde.');
  // Chiffrement activé : archive chiffrée (par défaut) ou en clair, au choix, avec avertissement.
  let encrypted = false;
  if (sec.ks) {
    if (sec.ks.migration || (sec.migration && sec.migration.running)) {
      throw new Error('Le chiffrement (ou le déchiffrement) de vos données est en cours : réessayez quand il sera terminé.');
    }
    const c = await dialog.showMessageBox(parentWindow(), {
      type: 'question',
      title: 'Exporter une sauvegarde complète',
      message: 'Exporter la sauvegarde chiffrée ou en clair ?',
      detail:
        'Chiffrée (recommandé) : l’archive ne peut être restaurée qu’avec votre clé de secours' +
        (sec.ks.password ? ' ou votre mot de passe actuel' : '') +
        '. Sans eux, elle est définitivement illisible.\n\n' +
        'En clair : toute personne qui accède à l’archive peut lire vos livres, extraits, notes et écrits.',
      buttons: ['Chiffrée (recommandé)', 'En clair…', 'Annuler'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (c.response === 2) return;
    if (c.response === 1) {
      const w = await dialog.showMessageBox(parentWindow(), {
        type: 'warning',
        title: 'Exporter une sauvegarde en clair',
        message: 'Exporter vos données sans chiffrement ?',
        detail: 'L’archive contiendra vos livres, extraits, notes et écrits lisibles par n’importe qui. Rangez-la en lieu sûr (disque chiffré, coffre).',
        buttons: ['Exporter en clair', 'Annuler'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      if (w.response !== 0) return;
    } else encrypted = true;
  }
  const r = await dialog.showSaveDialog(parentWindow(), {
    title: 'Exporter une sauvegarde complète',
    defaultPath: path.join(app.getPath('documents'), `Marginalia-sauvegarde-${localDay()}${encrypted ? '-chiffree' : ''}.zip`),
    filters: [{ name: 'Archive ZIP', extensions: ['zip'] }],
  });
  if (r.canceled || !r.filePath) return;
  let dest = path.resolve(r.filePath);
  if (path.extname(dest).toLowerCase() !== '.zip') dest += '.zip';
  if (dest === userData() || isInside(dest, userData())) throw new Error('Choisissez un dossier en dehors des données de Marginalia.');
  backupBusy = true;
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'marginalia-export-'));
  const tmpZip = `${dest}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await flushAll();
    // Instantané cohérent de la base : lu dans la file d'écriture (aucune écriture en même temps).
    let dbText = null;
    const snap = saveChain.catch(() => {}).then(async () => {
      const cur = await readDbFile(dbPath());
      dbText = cur.ok ? cur.text : null;
    });
    saveChain = snap;
    await snap;
    if (!dbText) throw new Error('La base actuelle est introuvable ou illisible : rien à exporter.');
    const files = (await zipkit.listFiles(libraryRoot(), 'library')).filter((f) => !f.rel.endsWith('.tmp'));
    const info = { app: 'Marginalia', format: 1, version: app.getVersion(), createdAt: new Date().toISOString(), files: files.length, encrypted };
    // Archive chiffrée : la clé de données y est rangée sous ses enveloppes « clé de secours » et
    // « mot de passe » (jamais celle du trousseau, propre à cet ordinateur).
    if (encrypted) Object.assign(info, { keyId: sec.ks.keyId, keys: { recovery: sec.ks.recovery, password: sec.ks.password || null } });
    const manifest = JSON.stringify(info, null, 2);
    if (sec.ks) {
      // Chiffrement activé : archive écrite ici (fichiers lus un à un, déchiffrés en mémoire pour
      // une archive en clair ; aucun fichier en clair sur le disque).
      const dek = sec.dek;
      await zipkit.writeZip(tmpZip, [
        { name: 'manifest.json', data: Buffer.from(manifest, 'utf8') },
        { name: 'db.json', data: encrypted ? vault.seal(dek, Buffer.from(dbText, 'utf8')) : Buffer.from(dbText, 'utf8') },
        ...files.map((f) => ({
          name: f.rel,
          read: async () => {
            const buf = await fsp.readFile(f.full);
            if (encrypted) return vault.isSealed(buf) ? buf : vault.seal(dek, buf);
            return vault.isSealed(buf) ? vault.open(dek, buf) : buf;
          },
        })),
      ]);
    } else if (SYSTEM_ZIP) {
      await fsp.writeFile(path.join(staging, 'manifest.json'), manifest);
      await fsp.writeFile(path.join(staging, 'db.json'), dbText);
      await execTool(zipBin(), ['-q', '-X', tmpZip, 'manifest.json', 'db.json'], staging);
      if (files.length) await execTool(zipBin(), ['-r', '-q', '-X', '-y', tmpZip, 'library', '-x', '*.tmp'], userData());
    } else {
      await zipkit.writeZip(tmpZip, [
        { name: 'manifest.json', data: Buffer.from(manifest, 'utf8') },
        { name: 'db.json', data: Buffer.from(dbText, 'utf8') },
        ...files.map((f) => ({ name: f.rel, file: f.full })),
      ]);
    }
    await fsp.rename(tmpZip, dest);
    diag('sauvegarde', 'export complet', { fichiers: files.length, taille: (await fsp.stat(dest)).size, chiffree: encrypted });
    notify(
      `Sauvegarde complète${encrypted ? ' chiffrée' : ''} enregistrée : « ${path.basename(dest)} » (${files.length} fichier${files.length > 1 ? 's' : ''}).`,
      'success',
    );
    shell.showItemInFolder(dest);
  } finally {
    backupBusy = false;
    fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    fsp.rm(tmpZip, { force: true }).catch(() => {});
  }
}

/**
 * Clé de données d'une archive chiffrée : celle de cette installation si c'est la même, sinon
 * demandée à l'utilisateur (clé de secours, ou mot de passe en vigueur lors de l'export).
 */
async function archiveKeyFor(manifest) {
  if (sec.dek && sec.ks && manifest.keyId === sec.ks.keyId) return sec.dek;
  const keys = manifest.keys || {};
  for (let attempt = 0; attempt < 5; attempt++) {
    const v = await askRenderer({
      kind: 'archive-secret',
      title: 'Sauvegarde chiffrée',
      message:
        (attempt ? 'Clé de secours ou mot de passe incorrect. ' : '') +
        'Cette sauvegarde est chiffrée. Saisissez sa clé de secours' +
        (keys.password ? ', ou le mot de passe de Marginalia au moment où elle a été créée.' : '.'),
    });
    if (v == null || v === '') throw new Error('Restauration annulée : la sauvegarde chiffrée n’a pas pu être ouverte.');
    let dek = vault.looksLikeRecoveryKey(v) ? vault.unwrapWithRecovery(v, keys.recovery) : null;
    if (!dek && keys.password) dek = await vault.unwrapWithPassword(v, keys.password);
    if (dek && vault.keyId(dek) === manifest.keyId) return dek;
  }
  throw new Error('Clé de secours ou mot de passe incorrect : restauration abandonnée.');
}
/** Contenu en clair d'un fichier d'archive (chiffré avec `key`, ou déjà en clair). */
function openArchived(buf, key) {
  if (!vault.isSealed(buf)) return buf;
  if (!key) throw new Error('Cette archive contient des fichiers chiffrés avec une clé inconnue.');
  return vault.open(key, buf);
}

/** Dossier d'une archive extraite qui contient db.json (racine, ou unique sous-dossier). */
async function findBackupRoot(dir) {
  if (fs.existsSync(path.join(dir, 'db.json'))) return dir;
  const subs = (await fsp.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory() && d.name !== '__MACOSX');
  if (subs.length === 1 && fs.existsSync(path.join(dir, subs[0].name, 'db.json'))) return path.join(dir, subs[0].name);
  return null;
}

async function restoreFullBackup() {
  if (backupBusy) return;
  const win = parentWindow();
  const pick = await dialog.showOpenDialog(win, {
    title: 'Restaurer une sauvegarde',
    properties: ['openFile'],
    filters: [{ name: 'Sauvegarde Marginalia', extensions: ['zip', 'json'] }],
  });
  if (pick.canceled || !pick.filePaths[0]) return;
  if (isLocked()) throw new Error('Déverrouillez Marginalia avant de restaurer une sauvegarde.');
  if (sec.ks && (sec.ks.migration || (sec.migration && sec.migration.running))) {
    throw new Error('Le chiffrement (ou le déchiffrement) de vos données est en cours : réessayez quand il sera terminé.');
  }
  const src = pick.filePaths[0];
  const isJson = path.extname(src).toLowerCase() === '.json';
  const ok = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Restaurer une sauvegarde',
    message: `Remplacer vos données actuelles par la sauvegarde « ${path.basename(src)} » ?`,
    detail:
      (isJson
        ? 'Livres, écrits, extraits, cartes et réglages seront remplacés par ceux de la sauvegarde (les fichiers des livres restent en place). '
        : 'Toute la bibliothèque (livres, écrits, extraits, cartes, réglages et fichiers) sera remplacée par celle de la sauvegarde. ') +
      'L’état actuel est d’abord mis de côté dans le dossier « backups » de Marginalia.',
    buttons: ['Restaurer', 'Annuler'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (ok.response !== 0) return;
  backupBusy = true;
  const staging = path.join(userData(), `restauration-${crypto.randomBytes(6).toString('hex')}`);
  const aside = path.join(backupsDir(), `avant-restauration-${stamp()}`);
  const moved = []; // [de, vers] pour revenir en arrière en cas d'échec
  let archiveKey = null;
  try {
    // 1. Lire et vérifier la sauvegarde AVANT de toucher aux données actuelles.
    let dbText;
    let newLibrary = null;
    if (isJson) {
      const r = await readDbFile(src);
      if (!r.ok && r.error && r.error.code === 'MG_BADKEY') throw new Error('Ce fichier est chiffré avec une autre clé que celle de cette installation.');
      if (!r.ok) throw new Error('Ce fichier n’est pas une base Marginalia valide.');
      dbText = r.text;
    } else {
      await fsp.mkdir(staging, { recursive: true });
      if (SYSTEM_ZIP) {
        // Outils système : les noms et les liens sont d'abord vérifiés sur la table de l'archive (ZIP64
        // compris). Table illisible : archive refusée, jamais extraite sans vérification.
        const entries = await zipkit.readZipEntries(src);
        for (const en of entries) {
          if (!zipkit.safeEntryName(en.name) || en.isLink) throw new Error(`Archive refusée : chemin interdit (${en.name})`);
        }
      }
      if (IS_MAC) await execTool('/usr/bin/ditto', ['-x', '-k', src, staging], staging);
      else if (SYSTEM_ZIP) await execTool('unzip', ['-q', src, '-d', staging, '-x', '__MACOSX/*'], staging);
      else await zipkit.extractZip(src, staging, (name) => !name.startsWith('__MACOSX/'));
      await zipkit.assertPlainTree(staging);
      const root = await findBackupRoot(staging);
      if (!root) throw new Error('Cette archive ne contient pas de sauvegarde Marginalia valide (db.json absent ou illisible).');
      let manifest = null;
      try {
        manifest = JSON.parse(await fsp.readFile(path.join(root, 'manifest.json'), 'utf8'));
      } catch {
        manifest = null; // anciennes archives, ou archive faite à la main
      }
      // Archive chiffrée : sa clé (la même que celle-ci, ou demandée) ; sinon la clé actuelle pour
      // d'éventuels fichiers chiffrés.
      archiveKey = manifest && manifest.encrypted ? await archiveKeyFor(manifest) : sec.dek;
      try {
        const text = openArchived(await fsp.readFile(path.join(root, 'db.json')), archiveKey).toString('utf8');
        if (!isDbObject(JSON.parse(text))) throw new Error('contenu inattendu');
        dbText = text;
      } catch (e) {
        throw new Error('Cette archive ne contient pas de sauvegarde Marginalia valide (db.json absent ou illisible).');
      }
      newLibrary = path.join(root, 'library');
      if (!fs.existsSync(newLibrary)) await fsp.mkdir(newLibrary, { recursive: true });
      // Fichiers remis au format de cette installation (chiffrés avec sa clé, ou en clair).
      for (const f of await zipkit.listFiles(newLibrary)) {
        const buf = await fsp.readFile(f.full);
        if (spacesKit.isSealed(buf)) continue; // fichier d'un espace chiffré : garde sa propre clé
        const plain = openArchived(buf, archiveKey);
        const out = encodeOut(plain);
        if (out !== buf) await writeAtomic(f.full, out);
      }
    }
    // 2. Le rendu écrit ce qui attend, puis plus aucune écriture de l'ancienne page n'est acceptée.
    await flushAll();
    savesBlocked = true;
    await waitSaves();
    // File des espaces (enregistrements, entretien en arrière-plan) : attendue jusqu'au bout. INDISPENSABLE :
    // un pas déjà engagé (décision prise, avant backupBusy) écrit encore sa copie puis la renomme à la place
    // du fichier ; sans cette attente, il le ferait APRÈS la restauration, par-dessus un fichier restauré
    // (un fichier scellé de la sauvegarde remplacé par une version en clair : voir le test
    // test-electron-spaces-tamper.mjs, section restauration). Les pas suivants s'arrêtent d'eux-mêmes (backupBusy).
    await spaceSaveChain.catch(() => {});
    // 3. État actuel mis de côté (renommages : instantané, sans copie).
    await fsp.mkdir(aside, { recursive: true });
    const move = async (from, to) => {
      if (!fs.existsSync(from)) return;
      await fsp.rename(from, to);
      moved.push([from, to]);
    };
    await move(dbPath(), path.join(aside, 'db.json'));
    await move(dbPath() + '.bak', path.join(aside, 'db.json.bak'));
    // Repère des générations des espaces chiffrés : la sauvegarde remet des capsules plus anciennes,
    // voulues ; le repère repart de ce qu'elle contient.
    await move(anchorFile(), path.join(aside, 'spaces-anchor.json'));
    if (newLibrary) await move(libraryRoot(), path.join(aside, 'library'));
    // Liste des dossiers en quarantaine : elle décrit la bibliothèque mise de côté, elle la suit.
    if (newLibrary) await move(quarantineFile(), path.join(aside, 'quarantaine.json'));
    // 4. Mise en place de la sauvegarde.
    if (newLibrary) await move(newLibrary, libraryRoot());
    await writeData(dbPath(), dbText);
    await rotateBackups('avant-restauration-', 2);
    diag('sauvegarde', 'restauration', path.basename(src));
    noticesReady = false; // l'avis est pour la page rechargée, pas pour l'ancienne
    notify(`Sauvegarde « ${path.basename(src)} » restaurée. L’état précédent est conservé dans le dossier « backups ».`, 'success');
  } catch (e) {
    // Retour à l'état d'avant, dans l'ordre inverse.
    for (const [from, to] of moved.reverse()) await fsp.rename(to, from).catch((err) => diag('sauvegarde', 'retour arriere', err && err.message));
    if (moved.length) await fsp.rm(aside, { recursive: true, force: true }).catch(() => {});
    savesBlocked = false;
    throw e;
  } finally {
    backupBusy = false;
    if (archiveKey && archiveKey !== sec.dek) vault.wipe(archiveKey);
    fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
  // 5. L'interface repart de la base restaurée.
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.reload();
}

function backupAction(label, fn) {
  return {
    label,
    click: () =>
      Promise.resolve()
        .then(() => {
          if (isLocked()) throw new Error('Déverrouillez Marginalia d’abord.');
          return fn();
        })
        .catch((e) => {
          diag('sauvegarde', label, e && e.message);
          dialog.showErrorBox(label.replace(/…$/, ''), String((e && e.message) || e));
        }),
  };
}
const exportBackupItem = backupAction('Exporter une sauvegarde complète…', exportFullBackup);
const restoreBackupItem = backupAction('Restaurer une sauvegarde…', restoreFullBackup);

// ── Menus (français) ─────────────────────────────────────────
// Pas d'accélérateurs ⌘O / ⌘K / ⌘F / ⌘S actifs : ils appartiennent à l'application (rendu).
// Les raccourcis affichés dans les menus Windows sont donc décoratifs (registerAccelerator: false).
function sendMenuCommand(cmd) {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) win.webContents.send('marginalia:menu', cmd);
}

const exportDiagnosticItem = {
  label: 'Exporter le journal de diagnostic',
  click: async () => {
    try {
      const src = path.join(app.getPath('userData'), 'diagnostic.log');
      const dst = path.join(app.getPath('downloads'), 'Marginalia-diagnostic.log');
      if (diagStream) await new Promise((r) => diagStream.write('', r));
      // Lignes chiffrées (chiffrement activé) : remises en clair pour l'export, qui est un geste explicite.
      const text = await fsp.readFile(src, 'utf8');
      if (text.includes('ENC1:')) {
        const out = text.split('\n').map((l) => {
          if (!vault.isSealedLine(l)) return l;
          if (!sec.dek) return '[ligne chiffrée : déverrouillez Marginalia pour l’exporter]';
          try {
            return vault.openLine(sec.dek, l);
          } catch {
            return '[ligne chiffrée illisible]';
          }
        });
        await fsp.writeFile(dst, out.join('\n'));
      } else await fsp.copyFile(src, dst);
      shell.showItemInFolder(dst);
    } catch (e) {
      dialog.showErrorBox('Journal de diagnostic', 'Aucun journal à exporter pour l’instant.');
    }
  },
};

// Commandes de l'éditeur venues du menu (canal distinct de 'marginalia:menu') : le rendu les reçoit
// par host.onEditorCommand (src/features/editor/painterMenu.ts → pinceau de mise en forme).
function sendEditorCommand(cmd, win) {
  const w = win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow() || mainWindow;
  if (w && !w.isDestroyed()) w.webContents.send('marginalia:editor-command', cmd);
}

/**
 * Raccourcis du pinceau de mise en forme (« Reproduire la mise en forme ») et de « Coller sans le style ».
 *   Mac : ⌥⌘C / ⌥⌘V ; « Coller sans le style » garde ⌥⇧⌘V (celui de macOS, sans conflit).
 *   Windows / Linux : Ctrl+Maj+C / Ctrl+Maj+V (⌘⌥ → Ctrl+Maj, voir src/lib/keys.ts). Le rôle
 *   pasteAndMatchStyle afficherait sinon Ctrl+Maj+V lui aussi (accélérateur par défaut d'Electron) :
 *   « Coller sans le style » passe à Ctrl+Maj+Alt+V. Dans un champ de saisie hors du document,
 *   Ctrl+Maj+V reste le « coller en texte brut » de Chromium (la page le traite, le menu n'est pas appelé).
 * Ordre de traitement d'une touche dans Electron : la page d'abord (le pinceau l'intercepte en phase de
 * capture et appelle preventDefault quand le curseur est dans le texte), puis l'accélérateur du menu
 * seulement si la page ne l'a pas consommée. Les éléments ci-dessous sont donc le relais quand la touche
 * n'a pas été prise par la page (focus sur la barre d'outils, ou si macOS donne la main au menu d'abord) :
 * jamais les deux à la fois.
 */
const PAINTER_ACCELERATORS = {
  darwin: { copy: 'Alt+Command+C', paste: 'Alt+Command+V', plain: 'Alt+Shift+Command+V' },
  other: { copy: 'Ctrl+Shift+C', paste: 'Ctrl+Shift+V', plain: 'Ctrl+Shift+Alt+V' },
};

function editMenuTemplate(platform = process.platform) {
  const k = platform === 'darwin' ? PAINTER_ACCELERATORS.darwin : PAINTER_ACCELERATORS.other;
  return {
    label: 'Édition',
    submenu: [
      { role: 'undo', label: 'Annuler' },
      { role: 'redo', label: 'Rétablir' },
      { type: 'separator' },
      { role: 'cut', label: 'Couper' },
      { role: 'copy', label: 'Copier' },
      { role: 'paste', label: 'Coller' },
      { role: 'pasteAndMatchStyle', label: 'Coller sans le style', accelerator: k.plain, ...(platform !== 'darwin' && { registerAccelerator: true }) },
      { role: 'delete', label: 'Supprimer' },
      { role: 'selectAll', label: 'Tout sélectionner' },
      { type: 'separator' },
      { id: 'copy-format', label: 'Copier la mise en forme', accelerator: k.copy, click: (_i, win) => sendEditorCommand('copy-format', win) },
      { id: 'paste-format', label: 'Coller la mise en forme', accelerator: k.paste, click: (_i, win) => sendEditorCommand('paste-format', win) },
    ],
  };
}

const devItems = () => (DEV_URL ? [{ type: 'separator' }, { role: 'reload', label: 'Recharger' }, { role: 'toggleDevTools', label: 'Outils de développement' }] : []);

function macMenuTemplate() {
  return [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: 'À propos de Marginalia' },
        { type: 'separator' },
        { role: 'services', label: 'Services' },
        { type: 'separator' },
        { role: 'hide', label: 'Masquer Marginalia' },
        { role: 'hideOthers', label: 'Masquer les autres' },
        { role: 'unhide', label: 'Tout afficher' },
        { type: 'separator' },
        { role: 'quit', label: 'Quitter Marginalia' },
      ],
    },
    { label: 'Fichier', submenu: [exportBackupItem, restoreBackupItem, { type: 'separator' }, lockMenuItem(), { type: 'separator' }, { role: 'close', label: 'Fermer la fenêtre' }] },
    editMenuTemplate(),
    {
      label: 'Présentation',
      submenu: [
        { role: 'resetZoom', label: 'Taille réelle' },
        { role: 'zoomIn', label: 'Agrandir' },
        { role: 'zoomOut', label: 'Réduire' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Plein écran' },
        ...devItems(),
      ],
    },
    {
      label: 'Fenêtre',
      submenu: [
        { role: 'minimize', label: 'Placer dans le Dock' },
        { role: 'zoom', label: 'Zoom' },
        { type: 'separator' },
        { role: 'front', label: 'Tout ramener au premier plan' },
      ],
    },
    { role: 'help', label: 'Aide', submenu: [exportDiagnosticItem] },
  ];
}

/** Windows (et Linux) : pas de menu « app » ; la barre de menus est masquée (Alt l'affiche, voir le rendu). */
function otherMenuTemplate() {
  return [
    {
      label: '&Fichier',
      submenu: [
        { label: 'Importer…', accelerator: 'Ctrl+O', registerAccelerator: false, click: () => sendMenuCommand('import') },
        { type: 'separator' },
        exportBackupItem,
        restoreBackupItem,
        { type: 'separator' },
        lockMenuItem(),
        { type: 'separator' },
        { role: 'quit', label: 'Quitter', accelerator: 'Alt+F4' },
      ],
    },
    editMenuTemplate(),
    {
      label: '&Affichage',
      submenu: [
        { role: 'resetZoom', label: 'Taille réelle' },
        { role: 'zoomIn', label: 'Agrandir' },
        { role: 'zoomOut', label: 'Réduire' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Plein écran' },
        ...devItems(),
      ],
    },
    {
      label: 'Ai&de',
      submenu: [
        { label: 'Aide de Marginalia', accelerator: 'F1', registerAccelerator: false, click: () => sendMenuCommand('help') },
        { type: 'separator' },
        exportDiagnosticItem,
        { type: 'separator' },
        {
          label: 'À propos de Marginalia',
          click: () =>
            dialog.showMessageBox(parentWindow(), {
              type: 'info',
              title: 'À propos de Marginalia',
              message: `Marginalia ${app.getVersion()}`,
              detail: 'Lire et étudier des textes philosophiques.\nTout reste sur cet ordinateur.\n© Axel Bierne',
              buttons: ['OK'],
            }),
        },
      ],
    },
  ];
}

// Tests (MARGINALIA_E2E=1) : le gabarit du menu Édition, pour vérifier la branche macOS depuis Linux.
if (E2E) globalThis.__marginaliaEditMenuTemplate = editMenuTemplate;

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate(IS_MAC ? macMenuTemplate() : otherMenuTemplate()));
}

// Windows : la barre de menus est cachée avec la barre de titre ; Alt seul (ou F10) l'ouvre sous
// forme de menu contextuel en haut à gauche de la fenêtre.
handle('marginalia:popupMenu', async (e) => {
  if (IS_MAC) return;
  const win = BrowserWindow.fromWebContents(e.sender);
  const menu = Menu.getApplicationMenu();
  if (win && menu) menu.popup({ window: win, x: 8, y: TITLEBAR_H - 8 });
});

// ── Cycle de vie ─────────────────────────────────────────────
// Tout premier lancement sur cet ordinateur : aucune donnée de Marginalia (base, copie, trousseau,
// sauvegardes). Une mise à jour ou une réinstallation garde ce dossier : ce n'est vrai que pour un
// nouvel utilisateur (sert à proposer la visite guidée). Calculé avant toute écriture.
let firstRun = false;
function computeFirstRun() {
  // Tests : jamais « premier lancement » (la visite gênerait les autres tests), sauf demande explicite.
  if (E2E) return process.env.MARGINALIA_E2E_FIRST_RUN === '1';
  const d = userData();
  return !['db.json', 'db.json.bak', 'keystore.json', 'backups'].some((n) => fs.existsSync(path.join(d, n)));
}
handle('marginalia:firstRun', () => firstRun);

/**
 * Autotest de l'app empaquetée (--mg-self-test=<rapport.json>) : interface chargée depuis app://, pont
 * preload, fichiers de dist/ servis, rendu PDF (fenêtre d'impression), quelques secondes sans plantage, et
 * portes de développement fermées. Écrit le rapport puis quitte. Lu par scripts/smoke-packaged.mjs.
 */
async function runSelfTest(file) {
  const r = { version: app.getVersion(), packaged: app.isPackaged, appPath: app.getAppPath(), checks: {}, consoleErrors: [], pageErrors: [], crashed: null, errors: [] };
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const until = async (fn, ms) => {
    const end = Date.now() + ms;
    for (;;) {
      try {
        const v = await fn();
        if (v) return v;
      } catch {
        /* pas encore */
      }
      if (Date.now() > end) throw new Error('délai dépassé');
      await sleep(250);
    }
  };
  try {
    const win = await until(() => mainWindow && !mainWindow.isDestroyed() && mainWindow, 60000);
    win.webContents.on('console-message', (e, level, message) => {
      const lv = e && e.level !== undefined ? e.level : level;
      const msg = String(e && e.message !== undefined ? e.message : message);
      if (lv === 'error' || lv === 3) (/^Uncaught/.test(msg) ? r.pageErrors : r.consoleErrors).push(msg.slice(0, 400));
    });
    win.webContents.on('render-process-gone', (_e, d) => (r.crashed = (d && d.reason) || 'renderer'));
    await until(() => win.webContents.executeJavaScript("!!document.querySelector('.app') && typeof window.marginalia === 'object' && window.marginalia.kind === 'electron'"), 60000);
    r.checks.ui = true;
    r.checks.url = win.webContents.getURL();
    r.checks.envClean = !process.env.VITE_DEV_SERVER_URL && !Object.keys(process.env).some((k) => k.startsWith('MARGINALIA_'));
    const assets = ['index.html', 'ocr/worker.min.js', 'ocr/tesseract-core-simd-lstm.wasm.js', 'ocr/lang/fra.traineddata.gz', 'ocr/lang/eng.traineddata.gz', 'pdfjs/cmaps/78-H.bcmap'];
    r.checks.assets = await win.webContents.executeJavaScript(
      `(async () => { const o = {}; for (const a of ${JSON.stringify(assets)}) { try { const x = await fetch('app://marginalia/' + a); o[a] = x.ok ? (await x.arrayBuffer()).byteLength : -x.status; } catch (e) { o[a] = String(e); } } return o; })()`,
    );
    const pdf = await withPrintWindow('<!doctype html><html><body><p>Marginalia</p></body></html>', { offscreen: true }, (w, fullBleed) => w.webContents.printToPDF(pdfOptions(fullBleed)));
    r.checks.pdfBytes = pdf ? pdf.length : 0;
    await sleep(3000);
    r.checks.alive = !r.crashed && !win.isDestroyed();
  } catch (e) {
    r.errors.push(String((e && e.message) || e));
  }
  try {
    fs.writeFileSync(file, JSON.stringify(r, null, 2));
  } catch (e) {
    console.error('autotest : rapport impossible à écrire', e);
  }
  app.exit(0);
}

app.whenReady().then(async () => {
  firstRun = computeFirstRun();
  // Chiffrement (option) : clé débloquée par le trousseau, ou écran de verrouillage dans la fenêtre.
  await initSecurity().catch((e) => diag('securite', 'initialisation', e));
  app.setAboutPanelOptions({ applicationName: 'Marginalia', copyright: '© Axel Bierne' });
  registerAppProtocol();
  // Confidentialité : l'app fonctionne entièrement hors ligne. Toute requête réseau sortante
  // (http, https, ws, wss, ftp) est bloquée ; seuls le protocole app://, file:, data: et blob: passent.
  // En développement, le serveur Vite local reste autorisé.
  const devUrl = process.env.VITE_DEV_SERVER_URL || '';
  let blockedLogged = 0;
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const u = details.url;
    const local = /^(app|file|data|blob|devtools|chrome-extension):/i.test(u) || (devUrl && (u.startsWith(devUrl.replace(/\/$/, '')) || /^wss?:\/\/localhost/.test(u)));
    if (!local && videoRequestAllowed(details)) return cb({ cancel: false });
    if (!local && blockedLogged++ < 50) {
      let host = '';
      try {
        host = new URL(u).host;
      } catch {
        host = u.slice(0, 60);
      }
      diag('reseau-bloque', details.resourceType || '', host); // hôte seulement : jamais l'adresse complète
    }
    cb({ cancel: !local });
  });
  // Seule la lecture des polices installées (pour l'éditeur) est accordée ; caméra, micro, géolocalisation… jamais.
  if (!IS_MAC) {
    // Aucun téléchargement de dictionnaire (Hunspell) hors macOS.
    session.defaultSession.setSpellCheckerEnabled(false);
    session.defaultSession.setSpellCheckerDictionaryDownloadURL('file:///nonexistent/');
  }
  // Polices locales, et écriture dans le presse-papiers (« Copier » : code de session, citation…) ; jamais sa lecture.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb, details) =>
    cb(perm === 'local-fonts' || perm === 'localFonts' || perm === 'clipboard-sanitized-write' || perm === 'fullscreen'),
  );
  // Lecteur YouTube : il refuse de se charger sans page d'origine identifiée (« erreur 153 ») ; une app
  // n'en a pas (app://). On présente le site de Marginalia, qui décrit l'app.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['https://www.youtube-nocookie.com/*'] }, (details, cb) => {
    const h = { ...details.requestHeaders };
    if (!h.Referer && !h.referer) h.Referer = 'https://marginalia-bice.vercel.app/';
    cb({ requestHeaders: h });
  });
  buildMenu();
  cleanStaleTemp().catch((e) => diag('nettoyage', e && e.message));
  cleanUpdates().catch((e) => diag('maj', 'nettoyage', e && e.message));
  startAutoLock();
  // Fichiers passés en argument au lancement (Windows, Linux : double-clic dans l'Explorateur ;
  // macOS passe par `open-file`).
  const argvFiles = process.argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-'));
  createWindow();
  if (SELF_TEST) void runSelfTest(SELF_TEST);
  queueOpen(argvFiles);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!IS_MAC) app.quit(); // Windows / Linux : fermer la dernière fenêtre quitte l'app
});

// Toute fenêtre ou vue créée (fenêtre principale, impression PDF) : pas de <webview>, pas de
// nouvelle fenêtre, pas de navigation hors de la page chargée par le processus principal.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => {
    if (mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents) return; // géré dans createWindow
    if (url !== contents.getURL()) event.preventDefault();
  });
});

// Quitter : chaque fenêtre écrit d'abord ses modifications en attente, puis on attend la dernière
// écriture de la base (au plus quelques secondes : une fenêtre figée ne bloque pas la fermeture).
/**
 * Avant que la clé des espaces ne meure avec l'app : la file des espaces (un pas d'entretien lent, et
 * derrière lui l'enregistrement que le rendu vient d'envoyer) est attendue jusqu'au bout, au plus
 * DRAIN_MS à la fois. À la borne, la personne choisit : attendre encore, ou quitter quand même en sachant
 * que les dernières modifications peuvent être perdues — toutes : chaque écriture de la base, bibliothèque
 * commune comprise, passe par cette file. Jamais en silence.
 */
async function quitDrain() {
  for (let round = 0; ; round++) {
    if (await drainSpaceChain(DRAIN_MS)) {
      // Le rendu a pu attendre son enregistrement plus que le délai de flushRenderer : il confirme.
      if (round || sp.unlocked.size) await flushAll().catch(() => {});
      if (await drainSpaceChain(DRAIN_MS)) return;
    }
    diag('espaces', 'fermeture : enregistrement d’un espace pas terminé', { tour: round });
    const answer = E2E && process.env.MARGINALIA_E2E_QUIT_ANSWERS
      ? (process.env.MARGINALIA_E2E_QUIT_ANSWERS.split(',')[round] || 'quit') === 'wait' ? 0 : 1
      : (
          await dialog.showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
            type: 'warning',
            buttons: ['Attendre', 'Quitter quand même'],
            defaultId: 0,
            cancelId: 0,
            message: 'Un enregistrement n’est pas terminé.',
            detail:
              'Marginalia termine une opération sur les fichiers d’un espace chiffré, et vos dernières modifications attendent derrière elle. ' +
              'Si vous quittez maintenant, les dernières modifications peuvent être perdues : celles des espaces chiffrés comme celles de la bibliothèque commune.',
          })
        ).response;
    if (answer !== 0) {
      diag('espaces', 'fermeture forcée : enregistrement d’un espace abandonné');
      return;
    }
  }
}
let appQuitting = false;
let quitReady = false;
app.on('before-quit', (event) => {
  wifiReceiver.stop('quit');
  wifiSender.stop('quit');
  shareSender.stop('quit');
  shareReceiver.cancel('quit');
  collabHost.stop('quit');
  collabGuest.leave();
  if (quitReady) return;
  event.preventDefault();
  if (appQuitting) return;
  appQuitting = true;
  flushAll()
    .catch((e) => diag('base', 'fermeture', e && e.message))
    // Espaces chiffrés : la clé ne part qu'une fois la file des espaces vide (voir quitDrain).
    .then(() => quitDrain())
    .catch((e) => diag('espaces', 'fermeture', e && e.message))
    // Internet (iroh) : points d'accès fermés proprement avant la sortie (au plus 2 s).
    .then(() => Promise.race([collabInternet.shutdown(), new Promise((r) => setTimeout(r, 2000))]))
    .catch((e) => diag('collab', 'fermeture internet', e && e.message))
    // Mise à jour demandée (« Redémarrer ») ou programmée à la fermeture : après l'écriture des données.
    .then(() => runPendingInstall())
    .catch((e) => diag('maj', 'fermeture', e && e.message))
    .finally(async () => {
      diag('app', 'fermeture');
      // Après le dernier enregistrement (qui a pu sceller une capsule) : la clé meurt avec le processus.
      lockAllSpaces();
      // Ce qui a été copié d'un espace ouvert (ou la clé de secours) ne survit pas à l'app (au plus 2 s).
      await Promise.race([clipWiping, sleep(2000)]).catch(() => {});
      quitReady = true;
      app.quit();
    });
});

/** Fichiers temporaires laissés par une session interrompue (marginalia-* du dossier temporaire, *.tmp, restaurations). */
async function cleanStaleTemp() {
  const old = Date.now() - 60 * 60 * 1000; // une heure : jamais ceux d'une opération en cours
  let n = 0;
  const sweep = async (dir, match) => {
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      if (!match(name)) continue;
      const f = path.join(dir, name);
      const st = await fsp.lstat(f).catch(() => null);
      if (!st || st.isSymbolicLink() || st.mtimeMs > old) continue;
      await fsp.rm(f, { recursive: true, force: true }).then(() => n++, () => {});
    }
  };
  await sweep(os.tmpdir(), (name) => name.startsWith('marginalia-'));
  await sweep(userData(), (name) => (name.startsWith('db.json.') && name.endsWith('.tmp')) || name.startsWith('restauration-'));
  await sweep(backupsDir(), (name) => name.endsWith('.tmp'));
  // Copies de travail d'une écriture ou d'une conversion (chiffrement) interrompue, dans la bibliothèque.
  for (const f of await zipkit.listFiles(libraryRoot()).catch(() => [])) {
    if (!f.rel.endsWith('.tmp')) continue;
    const st = await fsp.lstat(f.full).catch(() => null);
    if (st && st.isFile() && st.mtimeMs <= old) await fsp.rm(f.full, { force: true }).then(() => n++, () => {});
  }
  if (n) diag('nettoyage', `${n} fichier(s) temporaire(s) supprimé(s)`);
}
