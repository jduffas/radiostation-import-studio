// Parcours CD complet dans l'interface, sans lecteur : plateforme forcée à « linux » et faux
// `cdparanoia` en tête de PATH. Détection → sélection → rip → coupe → envoi → CD suivant.
'use strict';
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PORT = 19951, STUB_PORT = 8905;
const BASE = `http://127.0.0.1:${PORT}`, STUB = `http://127.0.0.1:${STUB_PORT}`;
const ROOT = path.join(__dirname, '.tmp', 'cd-flow');
const HOME = path.join(ROOT, 'home'), TMP = path.join(ROOT, 'tmp'), BIN = path.join(ROOT, 'bin');
const FIXTURE = path.join(__dirname, '.tmp', 'fixtures', 'already-normalized.wav');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = async u => (await fetch(u)).json();
const post = (u, o = {}) => fetch(u, { method: 'POST', body: JSON.stringify(o) });
async function waitUp(url) {
  for (let i = 0; i < 60; i++) { try { await fetch(url); return; } catch { await sleep(150); } }
  throw new Error('serveur non démarré : ' + url);
}

// disc : nombre de pistes ; « absent » : aucun disque ; fichier fail-rip : lecture en échec
const setDisc = n => fs.writeFileSync(path.join(ROOT, 'disc'), String(n));
const FAKE = `#!/bin/sh
N=$(cat "${ROOT}/disc")
case "$*" in
  *-Q*)
    [ "$N" = 0 ] && { echo "Unable to open disc" >&2; exit 1; }
    i=0; while [ $i -lt $N ]; do
      echo "  $((i+1)).    750 [00:10.00]    $((i*750)) [00:00.00]    no   no  2" >&2; i=$((i+1))
    done
    echo "TOTAL   $((N*750)) [00:10.00]    (audio only)" >&2 ;;
  *) [ -f "${ROOT}/fail-rip" ] && { echo "scratched" >&2; exit 1; }
     for o in "$@"; do :; done; cp "${FIXTURE}" "$o" ;;
esac
`;

(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  for (const d of [path.join(HOME, '.radiostation-import-studio'), TMP, BIN]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(BIN, 'cdparanoia'), FAKE, { mode: 0o755 });
  fs.writeFileSync(path.join(HOME, '.radiostation-import-studio', 'settings.json'),
    JSON.stringify({ server_url: STUB, device_token: 'jeton' }));
  setDisc(2);

  const stub = spawn('node', [path.join(__dirname, 'stub-backend.js')], { env: { ...process.env, STUB_PORT } });
  const srv = spawn('node', ['-e',
    'Object.defineProperty(process,"platform",{value:"linux"});require("./main.js")'],
  { cwd: path.resolve(__dirname, '..'), stdio: 'inherit', env: { ...process.env, PORT, HOME, TMPDIR: TMP, PATH: `${BIN}:${process.env.PATH}` } });
  process.on('exit', () => { srv.kill(); stub.kill(); });
  await waitUp(`${BASE}/settings`); await waitUp(`${STUB}/_last`);

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const jsErrors = [];
  page.on('pageerror', e => jsErrors.push(e.message));
  const shot = n => page.screenshot({ path: path.join(ROOT, `${n}.png`) });

  const ripTo = async (titles) => {
    await page.click('#btn-toc:not([disabled])');
    await page.waitForSelector('#btn-start-rip', { timeout: 20000 });
    for (const [i, t] of titles.entries()) await page.locator('.toc-title').nth(i).fill(t);
    await shot('selection');
    await page.click('#btn-start-rip');
  };

  await page.goto(BASE);
  await page.waitForSelector('#btn-mode-cd'); await shot('accueil');
  await page.click('#btn-mode-cd');
  await page.waitForSelector('#btn-toc');
  check('CD détecté : 2 pistes', (await page.textContent('.card-header')).includes('2 piste'));

  // ── CD n°1 ──
  await ripTo(['"Heroes"', 'Été']);
  await page.waitForSelector('#btn-confirm-track', { timeout: 20000 });
  await sleep(1200); await shot('editeur');
  const previewLen = (await (await fetch(`${BASE}/rip-preview/1`)).arrayBuffer()).byteLength;
  check('pré-écoute servie en entier', previewLen === fs.statSync(FIXTURE).size, String(previewLen));

  // Coupe en échec → on reste sur la piste, message visible
  await page.route('**/trim', r => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disque plein"}' }));
  await page.evaluate(() => { document.querySelectorAll('.mode-tab').forEach(b => { if (/volume/i.test(b.textContent)) b.click(); }); });
  await page.$eval('#vol-slider', el => { el.value = '-3'; el.dispatchEvent(new Event('input')); });
  await page.click('#btn-confirm-track');
  await page.waitForSelector('.toast', { timeout: 5000 });
  check('coupe en échec : message affiché', (await page.textContent('.toast')).includes('disque plein'));
  check('coupe en échec : reste sur la piste 1', (await page.textContent('.card-header')).includes('Piste 1 / 2'));
  await page.unroute('**/trim');

  // Double clic sur Valider → une seule coupe
  let trims = 0;
  page.on('request', r => { if (r.url().endsWith('/trim')) trims++; });
  await page.evaluate(() => { const b = document.getElementById('btn-confirm-track'); b.click(); b.click(); });
  await page.waitForFunction(() => document.querySelector('.card-header')?.textContent.includes('Piste 2 / 2'), null, { timeout: 15000 });
  check('double clic : une seule coupe', trims === 1, String(trims));

  // Envoi en échec → réessai possible, puis succès
  await post(`${STUB}/_mode`, { mode: 'fail' });
  await sleep(800);
  await page.click('#btn-skip-track');
  await page.waitForSelector('#btn-retry-upload', { timeout: 15000 });
  check('échec d\'envoi : réessai proposé', true);
  await post(`${STUB}/_mode`, { mode: 'ok' });
  await page.click('#btn-retry-upload');
  await page.waitForSelector('#btn-send-all', { timeout: 15000 });
  await shot('envoi');
  const ups = (await get(`${STUB}/_last`)).filter(r => r.fileCount && r.mode === 'ok');
  check('un envoi par piste, métadonnées saisies transmises', ups.length === 2 && ups[0].metadata[0].title === '"Heroes"' && ups[1].metadata[0].title === 'Été', JSON.stringify(ups.map(u => u.metadata)));
  await page.selectOption('.meta-franco[data-idx="0"]', 'oui');
  await page.click('#btn-send-all');
  await page.waitForSelector('#btn-new-cd', { timeout: 15000 });
  // Piste 1 baissée de 3 dB dans l'éditeur → remesurée ; piste 2 telle quelle (-14 LUFS)
  const sent = (await get(`${STUB}/_last`)).filter(r => r.url.endsWith('/import')).map(r => r.payload);
  check('niveau envoyé avec chaque piste, remesuré après montage',
    sent.length === 2 && Math.abs(sent[0].loudness_lufs + 17) < 0.3 && Math.abs(sent[1].loudness_lufs + 14) < 0.3
    && Math.abs(sent[1].true_peak_dbtp - sent[0].true_peak_dbtp - 3) < 0.3, JSON.stringify(sent));
  check('« Francophone » envoyé seulement s\'il est renseigné',
    sent[0]?.is_francophone === true && !('is_francophone' in sent[1]), JSON.stringify(sent));
  check('fichiers temporaires supprimés après envoi', !fs.existsSync(path.join(TMP, 'radiostation-import-studio', 'track01.wav')));

  // ── CD n°2, inséré aussitôt : ni l'ancien écran, ni l'ancienne table des matières ──
  setDisc(3);
  await page.click('#btn-new-cd');
  await page.waitForSelector('#btn-toc:not([disabled])', { timeout: 10000 });
  check('CD suivant : retour à la détection', (await page.textContent('.card-header')).includes('3 piste'));
  fs.writeFileSync(path.join(ROOT, 'fail-rip'), '');
  await ripTo(['A']);
  await page.waitForSelector('#btn-back-idle', { timeout: 20000 });
  check('échec de lecture : pas de réessai d\'envoi trompeur', await page.locator('#btn-retry-upload').count() === 0);
  await shot('erreur');
  await page.click('#btn-back-idle');
  await page.waitForSelector('#btn-toc', { timeout: 10000 });
  check('échec de lecture : on peut recommencer', true);

  // ── Abandon pendant l'édition (deux clics) ──
  fs.rmSync(path.join(ROOT, 'fail-rip'));
  await ripTo(['A', 'B', 'C']);
  await page.waitForSelector('#btn-abandon', { timeout: 20000 });
  await page.click('#btn-abandon');
  check('abandon : confirmation demandée', (await get(`${BASE}/rip/status`)).status === 'trimming');
  await page.click('#btn-abandon');
  await page.waitForSelector('#btn-toc', { timeout: 10000 });
  check('abandon : retour à zéro', (await get(`${BASE}/rip/status`)).status === 'idle');

  // ── Plus de disque ──
  setDisc(0);
  await sleep(9000); // cache de détection : 8 s
  check('disque retiré : détecté', (await get(`${BASE}/status`)).cdDetected === false);
  check('aucune erreur JS', jsErrors.length === 0, jsErrors.join(' ; '));

  await browser.close();
  console.log(`\nPARCOURS CD: ${pass} ok, ${fail} échec(s)`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERREUR FATALE', e); process.exit(2); });
