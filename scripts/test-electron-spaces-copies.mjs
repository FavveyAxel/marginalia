// Espaces chiffrés et copies de la base gardées par l'app (Electron, de bout en bout).
//   1. La base et la bibliothèque mises de côté avant une restauration (backups/avant-restauration-*) :
//      ce qui entre ensuite dans un espace chiffré en est retiré (base) ou y est scellé (fichiers), comme
//      pour db.json.bak et les sauvegardes quotidiennes ; le reste de la copie est gardé.
//   2. Mot de passe, puis clé de secours changés : chaque copie (db.json.bak, backups/*.json,
//      avant-restauration-*) reçoit les nouvelles enveloppes de la clé : l'ancien mot de passe (ou
//      l'ancienne clé de secours) n'ouvre plus aucune copie ; le nouveau les ouvre toutes, et l'espace
//      se rouvre normalement (rien de perdu).
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-copies.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const spacesKit = require(path.join(ROOT, 'electron/spaces.cjs'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-copies-'));
const UD = path.join(home, 'donnees');
const TITLE = 'Titre-Secret-Copies-QX4';
const OLD_PW = 'ancien mot de passe 7781';
const NEW_PW = 'nouveau mot de passe 9152';
const ASIDE = path.join(UD, 'backups', 'avant-restauration-2026-12-01T00-00-00-000Z');
let app, page;
async function launch() {
  app = await electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    args: ['--no-sandbox', ROOT],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, VITE_DEV_SERVER_URL: '' },
    timeout: 120000,
  });
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 120000 });
  await page.evaluate(() => window.__store.getState().updateSettings({ tourDone: true, mascot: 'off' }));
}
const quit = async () => { await app.close().catch(() => {}); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const st = (fn, arg) => page.evaluate(fn, arg);
const flush = async () => { await st(() => window.__store.getState().updateSettings({})); await wait(900); };
/** Copies de la base gardées par l'app (celles qui portent des clés d'espaces). */
function copies() {
  const out = [path.join(UD, 'db.json.bak')];
  for (const n of fs.readdirSync(path.join(UD, 'backups'))) {
    if (n.endsWith('.json')) out.push(path.join(UD, 'backups', n));
    else if (n.startsWith('avant-restauration-')) for (const x of ['db.json', 'db.json.bak']) out.push(path.join(UD, 'backups', n, x));
  }
  return out.filter((f) => fs.existsSync(f));
}
const keysOf = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).spaceKeys || null; } catch { return null; } };
const rel = (f) => path.relative(UD, f);
async function opens(secret) {
  const r = {};
  for (const f of copies()) {
    const ks = keysOf(f);
    if (!ks) continue;
    const sk = await spacesKit.unlock(ks, secret);
    r[rel(f)] = !!sk;
    if (sk) sk.fill(0);
  }
  return r;
}
const nav = (id) => st((wsId) => window.__store.getState().navigate({ name: 'workspace', workspaceId: wsId, groupId: null }), id);

try {
  // ── Préparation : un écrit (titre reconnaissable) dans « Privé », un écrit commun ──
  await launch();
  const seed = await st(async ({ title }) => {
    const s = () => window.__store.getState();
    const pub = s().createWorkspace('Public').id;
    s().updateSettings({ activeWorkspaceId: pub });
    s().navigate({ name: 'workspace', workspaceId: pub, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles([{ name: 'Commun.md', data: new TextEncoder().encode('# Commun\n\nTexte commun.\n').buffer }]);
    const common = s().drafts[0].id;
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles([{ name: 'Journal.md', data: new TextEncoder().encode('# Journal\n\nTexte du journal.\n').buffer }]);
    const d = s().drafts.find((x) => x.id !== common);
    s().patch('drafts', d.id, { title });
    if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === d.id)) s().addToWorkspace(prive, null, 'draft', d.id);
    return { prive, pub, draft: d.id, common };
  }, { title: TITLE });
  await flush();
  await flush();
  await quit();
  // Une restauration faite plus tôt : base et bibliothèque d'alors mises de côté (contenu encore commun).
  fs.mkdirSync(ASIDE, { recursive: true });
  fs.copyFileSync(path.join(UD, 'db.json'), path.join(ASIDE, 'db.json'));
  fs.copyFileSync(path.join(UD, 'db.json'), path.join(ASIDE, 'db.json.bak'));
  fs.cpSync(path.join(UD, 'library'), path.join(ASIDE, 'library'), { recursive: true });
  ok(fs.readFileSync(path.join(ASIDE, 'db.json'), 'utf8').includes(TITLE), 'préparation : la copie mise de côté contient l’écrit, en clair');
  const asideDoc = path.join(ASIDE, 'library', seed.draft, 'document.docx');
  ok(fs.readFileSync(asideDoc).subarray(0, 2).toString() === 'PK', 'préparation : son fichier mis de côté est en clair');

  // ── 1. Chiffrement de l'espace ──
  await launch();
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]');
  await page.fill('[data-testid="space-new-password"]', OLD_PW);
  await page.fill('[data-testid="space-new-password2"]', OLD_PW);
  await page.click('[data-testid="space-encrypt-go"]');
  await page.waitForSelector('[data-testid="space-recovery"]');
  const oldKey = await page.getAttribute('[data-testid="space-recovery"]', 'data-key');
  await page.check('[data-testid="space-kept"]');
  await page.click('[data-testid="space-encrypt-go"]');
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
  await flush();
  await flush();
  for (const f of ['db.json', 'db.json.bak']) {
    const t = fs.readFileSync(path.join(ASIDE, f), 'utf8');
    ok(!t.includes(TITLE), `copie mise de côté (${f}) : l’écrit entré dans l’espace en est retiré`);
    ok(t.includes(seed.common), `copie mise de côté (${f}) : le reste est gardé (écrit commun)`);
  }
  const asideBuf = fs.readFileSync(asideDoc);
  ok(spacesKit.isSealed(asideBuf), 'copie mise de côté : le fichier de l’écrit entré dans l’espace y est scellé (pas supprimé)', asideBuf.subarray(0, 8).toString('latin1'));
  ok(fs.readFileSync(path.join(ASIDE, 'library', seed.common, 'document.docx')).subarray(0, 2).toString() === 'PK', 'copie mise de côté : le fichier de l’écrit commun est intact');
  const all = copies().filter((f) => fs.readFileSync(f, 'utf8').includes(TITLE)).map(rel);
  ok(all.length === 0, 'aucune copie de la base ne contient l’écrit en clair', all);

  // ── 2. Mot de passe changé ──
  // Copies faites depuis le chiffrement (elles portent donc les clés) : une sauvegarde quotidienne d'un
  // autre jour, et une restauration faite entre-temps.
  await quit();
  const ASIDE2 = path.join(UD, 'backups', 'avant-restauration-2026-12-02T00-00-00-000Z');
  fs.mkdirSync(ASIDE2, { recursive: true });
  fs.copyFileSync(path.join(UD, 'db.json'), path.join(ASIDE2, 'db.json'));
  fs.copyFileSync(path.join(UD, 'db.json'), path.join(UD, 'backups', 'quotidienne-2026-12-01.json'));
  const dailyTime = new Date('2026-12-01T12:00:00Z');
  fs.utimesSync(path.join(UD, 'backups', 'quotidienne-2026-12-01.json'), dailyTime, dailyTime);
  await launch();
  const withKeys = copies().filter((f) => keysOf(f)).map(rel);
  ok(withKeys.length >= 3, 'des copies portent les clés des espaces', withKeys);
  ok(Object.values(await opens(OLD_PW)).every(Boolean), 'avant le changement : l’ancien mot de passe ouvre les copies');
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Mot de passe des espaces chiffrés…' }).click();
  await page.waitForSelector('[data-testid="space-password-dialog"]');
  await page.fill('[data-testid="space-current"]', OLD_PW);
  await page.fill('[data-testid="space-new-password"]', NEW_PW);
  await page.fill('[data-testid="space-new-password2"]', NEW_PW);
  await page.click('[data-testid="space-change-go"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="space-current"]')?.value === '', null, { timeout: 30000 });
  await wait(1500);
  const oldOpens = await opens(OLD_PW);
  ok(Object.keys(oldOpens).length >= 2 && Object.values(oldOpens).every((v) => !v), 'mot de passe changé : l’ancien n’ouvre plus aucune copie', oldOpens);
  const newOpens = await opens(NEW_PW);
  ok(Object.values(newOpens).every(Boolean), 'mot de passe changé : le nouveau ouvre toutes les copies (restaurables)', newOpens);
  ok(keysOf(path.join(ASIDE2, 'db.json'))?.keyId === keysOf(path.join(UD, 'db.json'))?.keyId, 'même clé maîtresse dans la copie mise de côté et la base');
  ok(Math.abs(fs.statSync(path.join(UD, 'backups', 'quotidienne-2026-12-01.json')).mtimeMs - dailyTime.getTime()) < 2000, 'la copie réécrite garde sa date');

  // ── Clé de secours renouvelée ──
  ok(Object.values(await opens(oldKey)).every(Boolean), 'avant le renouvellement : l’ancienne clé de secours ouvre les copies');
  await page.fill('[data-testid="space-current"]', NEW_PW);
  await page.click('[data-testid="space-new-recovery"]');
  await page.waitForSelector('[data-testid="space-recovery"]', { timeout: 30000 });
  const newKey = await page.getAttribute('[data-testid="space-recovery"]', 'data-key');
  await wait(1500);
  const oldKeyOpens = await opens(oldKey);
  ok(Object.values(oldKeyOpens).every((v) => !v), 'clé de secours renouvelée : l’ancienne n’ouvre plus aucune copie', oldKeyOpens);
  ok(Object.values(await opens(newKey)).every(Boolean), 'clé de secours renouvelée : la nouvelle ouvre toutes les copies');
  await page.keyboard.press('Escape');
  await quit();

  // ── Rien de perdu : l'espace se rouvre avec le nouveau mot de passe ──
  await launch();
  await nav(seed.prive);
  await page.waitForSelector('[data-testid="space-locked"]');
  await page.fill('[data-testid="space-password"]', NEW_PW);
  await page.click('[data-testid="space-unlock"]');
  await page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 });
  ok(await st(({ id, t }) => window.__store.getState().drafts.find((d) => d.id === id)?.title === t, { id: seed.draft, t: TITLE }), 'l’espace se rouvre avec le nouveau mot de passe, son écrit est là');
  const readable = await st(async (id) => { const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx')); return b[0] === 0x50 && b[1] === 0x4b; }, seed.draft);
  ok(readable, 'le fichier de l’écrit se lit');
  await quit();
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  await quit();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
