'use strict';

/**
 * RadioStation Import Studio — serveur HTTP local (127.0.0.1:19847)
 *
 * Lancé par les coquilles natives (Swift / C# / Python) ou à la main : `node main.js`.
 *
 * Lecture CD : macOS → volume monté + afconvert, sinon dd ; Windows → CdReaderWin (IOCTL) ;
 * Linux → cdparanoia (paquet système requis). Traitement audio : ffmpeg (bundlé, sinon système).
 */

const http = require('node:http');
const https = require('node:https');
const { exec, execSync, spawn, execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { URL } = require('node:url');

const PORT = parseInt(process.env.PORT || '19847', 10);
const PLATFORM = process.platform; // 'linux' | 'darwin' | 'win32'
const TMP_DIR = path.join(os.tmpdir(), 'radiostation-import-studio');

// package.json copié à côté de main.js par les 3 scripts de build natifs (Resources/ mac,
// bundle/ linux, dossier win) — fallback 'dev' si absent (ex. main.js déplacé isolément).
const APP_VERSION = (() => {
  try { return require('./package.json').version; } catch { return 'dev'; }
})();

// ============================================================
// Résolution du chemin ffmpeg : ffmpeg-static (bundlé) > système
// ============================================================
// Pas de ffprobe : le paquet ffprobe-static livre un binaire x86_64 dans son dossier
// darwin/arm64 (« bad CPU type » sur Apple Silicon sans Rosetta) et rien pour linux/arm64.
// La seule donnée dont on a besoin (la durée) est donnée par ffmpeg lui-même.

let FFMPEG = 'ffmpeg';
let BUNDLED_FFMPEG = false;

try {
  const bundled = require('ffmpeg-static');
  if (bundled && fs.existsSync(bundled)) {
    FFMPEG = bundled;
    BUNDLED_FFMPEG = true;
  }
} catch { /* utilise ffmpeg système */ }

// ============================================================
// État du rip en cours
// ============================================================

// status : idle | detecting | ripping | normalizing | trimming | uploading | done | error
// canRetryUpload : en 'error', true si les pistes rippées sont encore là (échec d'envoi)
function initialRipState(status = 'idle') {
  return {
    status,
    totalTracks: 0,
    currentTrack: 0,
    progress: 0,
    fileIds: [],
    filesMetadata: [],
    mbMetadata: null,
    error: null,
    canRetryUpload: false,
    pendingFiles: undefined, // rempli pendant 'trimming' — cf. _pendingRip
  };
}

let ripState = initialRipState();

// Fichiers rippés en attente de coupe/upload (statut 'trimming') — vidé par finishRip()
// (POST /rip/confirm) ou en cas d'erreur. Séparé de ripState pour ne pas exposer filePath/meta
// complets côté HTTP (ripState.pendingFiles n'expose que name/trackNumber/title/vocalZones).
let _pendingRip = null;

function discardPendingRip() {
  for (const fpath of _pendingRip?.rippedPaths || []) {
    try { fs.unlinkSync(fpath); } catch { /* déjà supprimé */ }
  }
  _pendingRip = null;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ============================================================
// Paramètres persistants
// ============================================================

const SETTINGS_DIR = path.join(os.homedir(), '.radiostation-import-studio');
const SETTINGS_PATH = path.join(SETTINGS_DIR, 'settings.json');
// Ancien dossier (avant renommage "CD Ripper" -> "Import Studio", 14 juillet 2026) : lu en
// repli une seule fois si le nouveau dossier n'a pas encore de settings.json, pour ne pas
// perdre un appairage device_token déjà réalisé (ex. Mac de test) lors de la mise à jour de
// l'app. Jamais écrit ; la prochaine sauvegarde va dans SETTINGS_PATH.
const LEGACY_SETTINGS_PATH = path.join(os.homedir(), '.radiostation-cd-ripper', 'settings.json');

// Valeurs par défaut fusionnées à la lecture — garantit qu'un settings.json déjà existant
// (créé par une version antérieure de l'app, sans cette clé) active quand même la
// normalisation auto par défaut, au lieu de la voir retomber à `undefined` (falsy).
const DEFAULT_SETTINGS = {
  fast_rip_enabled: false, vocal_analysis_level: 'fast',
  normalize_on_import_enabled: true,
};

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) };
  } catch {
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(LEGACY_SETTINGS_PATH, 'utf8')) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }
}

function saveSettings(updates) {
  const current = loadSettings();
  const merged = { ...current, ...updates };
  try {
    fs.mkdirSync(SETTINGS_DIR, { recursive: true });
    // Contient le jeton d'appareil → lisible par l'utilisateur seul. Écriture atomique : un
    // arrêt en pleine écriture laissait un JSON tronqué, donc un appairage perdu.
    const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SETTINGS_PATH);
  } catch (e) {
    console.error('[settings] Erreur écriture:', e.message);
  }
  return merged;
}

// ============================================================
// Analyse vocale — détection des zones sans voix (FFmpeg)
// ============================================================

/**
 * Analyse un fichier audio pour détecter les zones sans voix (jingle intérieur).
 * Objectif produit : proposer le PONT MUSICAL entier (le jingle se cale sur la fin
 * de la zone), pas seulement des passages calmes.
 *
 * v3 (17 juil 2026) — trois signaux complémentaires par fenêtre de 250 ms
 * (signal normalisé mono 48 kHz, asetnsamples=12000 + astats reset=1) :
 *   1. « quiet » : RMS bande vocale 300–3500 Hz < médiane(fenêtres actives) − 10 dB.
 *      Breakdowns calmes (seul critère de la v1, aveugle aux ponts à plein volume).
 *   2. « tilt »  : tilt spectral = RMS(300–1200) − RMS(1200–3500) < médiane − 3,5 dB.
 *      La voix chantée concentre son énergie sous 1200 Hz ; un pont/solo brillant
 *      (guitare, synthé, cymbales) a un tilt bas.
 *   3. « supp »  : modèle appris RNNoise (models/bd.rnnn, filtre ffmpeg arnndn) —
 *      le filtre garde la voix et supprime le reste ; la suppression (RMS avant −
 *      RMS après) est faible pendant la voix, forte pendant l'instrumental.
 *      Fallback silencieux sans ce signal si le modèle est absent.
 * Segmentation : score combiné lissé (±1 s) + hystérésis (entrée 1.0 / maintien
 * 0.35) pour couvrir le pont d'un seul tenant, UNION avec les zones des critères
 * binaires quiet/tilt (recall). Bords : marge 5 s, zone longue pénétrant ≥ 15 s
 * vers l'intérieur tronquée au lieu d'être perdue. Limite connue (irréductible sans
 * séparation de sources) : une voix criée très brillante sur mur de guitares a le
 * même profil qu'un solo.
 *
 * ffmpeg est lancé avec cwd = répertoire temporaire dédié et des chemins RELATIFS
 * dans le filtergraph (fichiers stats + modèle) : un chemin absolu Windows
 * (`C:\...`) est invalide dans un filtergraph (le `:` termine l'option).
 *
 * @param {string} wavPath   Chemin du fichier audio à analyser
 * @param {number|null} durationMs  Durée totale estimée en ms (pour timeout)
 * @returns {Promise<Array<{start_ms,end_ms,duration_ms,avg_rms_db,kind}>>}
 */
const VOCAL_MODEL_SRC = path.join(__dirname, 'models', 'bd.rnnn');

/**
 * Point d'entrée de l'analyse : aiguillage selon le réglage utilisateur
 * `vocal_analysis_level` — le NIVEAU de performance (et donc d'usage CPU)
 * appartient à l'utilisateur :
 *   'fast' (défaut) : moteur ffmpeg ci-dessous (~2 s/titre) ;
 *   'precise' / 'precise_eco' : séparation de sources MDX-Net (vocal-precise.js,
 *     ~1-3 min/titre sur un poste de bureau, éco = moitié des cœurs), modèle
 *     ~64 Mo téléchargé au premier usage. Tout échec (plateforme sans
 *     onnxruntime, pas de réseau…) retombe silencieusement sur le mode rapide.
 */
async function analyzeVocalZones(wavPath, durationMs) {
  const level = loadSettings().vocal_analysis_level || 'fast';
  if (level === 'precise' || level === 'precise_eco') {
    try {
      const precise = require('./vocal-precise');
      const zones = await precise.analyzePrecise(wavPath, durationMs, level, FFMPEG, SETTINGS_DIR);
      if (zones) return zones;
      console.warn('[analyzeVocalZones] moteur précis indisponible → repli sur le mode rapide');
    } catch (e) {
      console.warn('[analyzeVocalZones] échec du moteur précis → repli sur le mode rapide:', e.message);
    }
  }
  return _analyzeVocalZonesFast(wavPath, durationMs);
}

async function _analyzeVocalZonesFast(wavPath, durationMs) {
  return new Promise((resolve) => {
    let workDir;
    try {
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-vocal-'));
    } catch (e) {
      console.warn('[analyzeVocalZones] mkdtemp impossible:', e.message);
      resolve([]);
      return;
    }
    const cleanup = () => {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    };

    // Copie du modèle dans le répertoire de travail (chemin relatif dans le
    // filtergraph, cf. ci-dessus).
    let hasModel = false;
    try {
      fs.writeFileSync(path.join(workDir, 'v.rnnn'), fs.readFileSync(VOCAL_MODEL_SRC));
      hasModel = true;
    } catch { /* fallback sans modèle */ }

    const nullOutput = PLATFORM === 'win32' ? 'NUL' : '/dev/null';
    const stats = 'asetnsamples=n=12000,astats=metadata=1:reset=1';
    const filterComplex =
      `[0:a]aformat=sample_rates=48000:channel_layouts=mono,asplit=${hasModel ? 3 : 2}[lo][hi]${hasModel ? '[vc]' : ''};` +
      `[lo]highpass=f=300,lowpass=f=1200,${stats},ametadata=mode=print:file=low.txt[loo];` +
      `[hi]highpass=f=1200,lowpass=f=3500,${stats},ametadata=mode=print:file=high.txt[hio]` +
      (hasModel ? `;[vc]arnndn=m=v.rnnn,highpass=f=300,lowpass=f=3500,${stats},ametadata=mode=print:file=voc.txt[vco]` : '');

    const args = [
      '-v', 'quiet',
      '-i', wavPath,
      '-filter_complex', filterComplex,
      '-map', '[loo]', '-f', 'null', nullOutput,
      '-map', '[hio]', '-f', 'null', nullOutput,
    ];
    if (hasModel) args.push('-map', '[vco]', '-f', 'null', nullOutput);

    const proc = spawn(FFMPEG, args, { cwd: workDir });

    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });

    // Timeout : 2× durée de la piste ou 5 minutes max
    const maxMs = Math.min(Math.max(60000, (durationMs || 240000) * 2), 300000);
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      cleanup();
      console.warn('[analyzeVocalZones] Timeout après', maxMs, 'ms');
      resolve([]);
    }, maxMs);

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        console.warn('[analyzeVocalZones] FFmpeg exit', code, stderr.slice(-200));
        cleanup();
        resolve([]);
        return;
      }
      try {
        const lowOutput = fs.readFileSync(path.join(workDir, 'low.txt'), 'utf8');
        const highOutput = fs.readFileSync(path.join(workDir, 'high.txt'), 'utf8');
        let vocOutput = null;
        if (hasModel) {
          try { vocOutput = fs.readFileSync(path.join(workDir, 'voc.txt'), 'utf8'); } catch {}
        }
        cleanup();
        resolve(_computeVocalZones(lowOutput, highOutput, vocOutput, durationMs));
      } catch (e) {
        cleanup();
        console.warn('[analyzeVocalZones] Erreur lecture stats:', e.message);
        resolve([]);
      }
    });

    proc.on('error', (e) => {
      clearTimeout(timer);
      cleanup();
      console.warn('[analyzeVocalZones] Erreur spawn:', e.message);
      resolve([]);
    });
  });
}

function _parseAstats(output) {
  const windows = [];
  let currentTime = -1;
  for (const line of output.split('\n')) {
    const tm = line.match(/pts_time:(\d+\.?\d*)/);
    if (tm) { currentTime = Math.round(parseFloat(tm[1]) * 1000); continue; }
    const rm = line.match(/lavfi\.astats\.Overall\.RMS_level=(-?[\d.]+|-inf)/);
    if (rm && currentTime >= 0) {
      const rms = rm[1] === '-inf' ? -90 : parseFloat(rm[1]);
      if (isFinite(rms)) windows.push({ time_ms: currentTime, rms_db: rms });
    }
  }
  return windows;
}

function _computeVocalZones(lowOutput, highOutput, vocOutput, totalDurationMs) {
  const WINDOW_MS = 250;
  const lowWindows = _parseAstats(lowOutput);
  const highWindows = _parseAstats(highOutput);
  const vocWindows = vocOutput ? _parseAstats(vocOutput) : null;

  // Jointure par index (mêmes fenêtres issues du même asplit) ; RMS bande complète
  // 300–3500 reconstruite par somme d'énergie des deux sous-bandes.
  const windows = [];
  let n = Math.min(lowWindows.length, highWindows.length);
  if (vocWindows) n = Math.min(n, vocWindows.length);
  for (let i = 0; i < n; i++) {
    const lo = lowWindows[i], hi = highWindows[i];
    const band = 10 * Math.log10(Math.pow(10, lo.rms_db / 10) + Math.pow(10, hi.rms_db / 10));
    windows.push({
      time_ms: lo.time_ms,
      band_db: band,
      tilt_db: lo.rms_db - hi.rms_db,
      supp_db: vocWindows ? band - vocWindows[i].rms_db : null,
    });
  }
  if (windows.length < 16) return [];

  // Seuils adaptatifs sur les fenêtres actives
  const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const active = windows.filter(w => w.band_db > -55);
  if (!active.length) return [];
  const quietThr = median(active.map(w => w.band_db)) - 10;
  const tiltThr = median(active.map(w => w.tilt_db)) - 3.5;
  const supps = active.map(w => w.supp_db).filter(v => v !== null && isFinite(v));
  const medSupp = supps.length >= 16 ? median(supps) : null;

  const total = totalDurationMs || (windows[windows.length - 1].time_ms + WINDOW_MS);
  const MIN_ZONE_MS = total > 30000 ? 2000 : 1000; // zones contenant du quiet
  const MIN_BRIDGE_MS = Math.max(MIN_ZONE_MS, 3000); // zones sans fenêtre quiet : anti-bruit
  const EDGE_MS = total > 30000 ? 5000 : 1;
  const GAP_MS = 1000; // tolérance de vide entre fenêtres d'une même zone

  const isQuietW = (w) => w.band_db < quietThr;

  // ── Score combiné « pas de voix » par fenêtre, borné signal par signal ──
  const scores = windows.map(w => {
    if (w.band_db <= -55) return 1.5; // quasi-silence : franchement sans voix
    const sQuiet = Math.max(0, Math.min(1.5, (quietThr - w.band_db) / 6));
    const sTilt = Math.max(-1, Math.min(1.5, (tiltThr - w.tilt_db) / 4));
    const sSupp = (medSupp !== null && w.supp_db !== null)
      ? Math.max(-1, Math.min(1.5, (w.supp_db - medSupp - 2.0) / 4))
      : 0;
    return sQuiet + sTilt + sSupp;
  });

  // Lissage : moyenne mobile ±4 fenêtres (±1 s)
  const SMOOTH_R = 4;
  const smoothed = scores.map((_, i) => {
    const a = Math.max(0, i - SMOOTH_R), b = Math.min(scores.length, i + SMOOTH_R + 1);
    let s = 0;
    for (let j = a; j < b; j++) s += scores[j];
    return s / (b - a);
  });

  // Hystérésis : on entre quand le score lissé passe T_IN, la zone s'étend dans les
  // deux sens tant qu'il reste au-dessus de T_OUT → couvre le pont d'un seul tenant.
  const T_IN = 1.0, T_OUT = 0.35;
  const hystZones = [];
  let i = 0;
  while (i < smoothed.length) {
    if (smoothed[i] >= T_IN) {
      let j0 = i, j1 = i;
      while (j0 > 0 && smoothed[j0 - 1] > T_OUT) j0--;
      while (j1 + 1 < smoothed.length && smoothed[j1 + 1] > T_OUT) j1++;
      hystZones.push([windows[j0].time_ms, windows[j1].time_ms + WINDOW_MS]);
      i = j1 + 1;
    } else {
      i++;
    }
  }

  // ── Zones des critères binaires (quiet / tilt), fusion avec tolérance de vide ──
  const flagged = windows.filter(w => isQuietW(w) || (w.band_db > -55 && w.tilt_db < tiltThr));
  const binZones = [];
  if (flagged.length) {
    let zStart = flagged[0].time_ms, zEnd = flagged[0].time_ms + WINDOW_MS;
    for (let k = 1; k <= flagged.length; k++) {
      const w = flagged[k];
      if (w && w.time_ms <= zEnd + GAP_MS) {
        zEnd = w.time_ms + WINDOW_MS;
      } else {
        binZones.push([zStart, zEnd]);
        if (w) { zStart = w.time_ms; zEnd = w.time_ms + WINDOW_MS; }
      }
    }
  }

  // ── Union des deux familles + filtres de durée par type d'évidence ──
  const winsIn = (s, e) => windows.filter(w => w.time_ms >= s && w.time_ms < e);
  const zoneOk = (s, e) => {
    const inWins = winsIn(s, e);
    const hasQuiet = inWins.some(isQuietW);
    return e - s >= (hasQuiet ? MIN_ZONE_MS : MIN_BRIDGE_MS);
  };
  const candidates = [...hystZones.filter(([s, e]) => zoneOk(s, e)),
                      ...binZones.filter(([s, e]) => zoneOk(s, e))]
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of candidates) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1] + 2 * WINDOW_MS) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }

  const zones = merged.map(([s, e]) => {
    const inWins = winsIn(s, e);
    const avg = inWins.length
      ? inWins.reduce((acc, w) => acc + w.band_db, 0) / inWins.length
      : -90;
    return {
      start_ms: s, end_ms: Math.min(e, total), duration_ms: Math.min(e, total) - s,
      avg_rms_db: Math.round(avg * 10) / 10,
      kind: inWins.some(isQuietW) ? 'quiet' : 'bridge',
    };
  });

  // Zones au bord de la piste : le rôle de l'intro/de la transition (cue points) est de
  // gérer un jingle en tête/queue — une zone "jingle intérieur" au bord fait doublon et
  // ne doit jamais être proposée (défaut signalé). Une petite zone de bord (fade, silence
  // de tête/queue) est JETÉE ; mais une longue zone qui pénètre franchement vers
  // l'intérieur (ex : solo final fusionné avec le fade de fin) est TRONQUÉE à la marge
  // au lieu d'être perdue entière.
  const KEEP_MS = 15000;
  const inside = [];
  for (let z of zones) {
    const start = Math.max(z.start_ms, EDGE_MS);
    const end = Math.min(z.end_ms, total - EDGE_MS);
    if (start > z.start_ms || end < z.end_ms) {
      if (end - start < KEEP_MS) continue;
      z = { ...z, start_ms: start, end_ms: end, duration_ms: end - start };
    }
    inside.push(z);
  }

  // Score de qualité (étape 2 — densité spectrale) : clarté = bande vocale du mix
  // dégagée par rapport au reste du titre (un jingle parlé y reste intelligible).
  // avg_rms_db est déjà la RMS bande 300-3500 Hz de la zone ; référence = médiane
  // des fenêtres actives (= quietThr + 10). Facteur borné à ±35 % : la durée reste
  // dominante. Le moteur précis (vocal-precise.js) fait pareil + calme transitoire.
  const medBandRef = quietThr + 10;
  for (const z of inside) {
    const clarity = 1 + Math.max(-0.35, Math.min(0.35, (medBandRef - z.avg_rms_db) / 12));
    z.score = Math.round(z.duration_ms * clarity);
  }
  inside.sort((a, b) => (b.score ?? b.duration_ms) - (a.score ?? a.duration_ms));

  return inside.slice(0, 5);
}

// ============================================================
// Détection du périphérique CD
// ============================================================

// `wmic` n'est plus installé par défaut depuis Windows 11 24H2 : sans remplacement, la détection
// retombait toujours sur D:, donc « aucun CD » dès que le lecteur portait une autre lettre.
// Résultat mis en cache (PowerShell met ~1 s à démarrer, /status est sondé en boucle).
let _winDriveCache = { ts: 0, drive: null };

function parseWindowsCdDrive(out) {
  const m = /^\s*([A-Z]:)/im.exec(out || '');
  return m ? m[1].toUpperCase() : null;
}

function detectWindowsCdDrive() {
  if (Date.now() - _winDriveCache.ts < 60000) return _winDriveCache.drive || 'D:';
  let drive = null;
  try {
    drive = parseWindowsCdDrive(execSync(
      'powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_LogicalDisk -Filter \'DriveType=5\' | ForEach-Object { $_.DeviceID }"',
      { timeout: 10000, encoding: 'utf8', windowsHide: true }
    ));
  } catch { /* PowerShell indisponible → D: */ }
  _winDriveCache = { ts: Date.now(), drive };
  return drive || 'D:';
}

function getCdDevice() {
  if (process.env.CD_DEVICE) return process.env.CD_DEVICE;
  if (PLATFORM === 'win32') return detectWindowsCdDrive();
  return '';
}

// ============================================================
// Windows — lecture bas niveau (IOCTL CDROM bruts, csharp-tray/CdReaderWin.cs)
// ============================================================
// Aucun build ffmpeg-static (toutes plateformes confondues, vérifié directement sur le
// binaire) ne supporte le protocole cdda:// — contrairement à macOS/Linux qui ont des chemins
// alternatifs (volume monté+afconvert, cdparanoia), Windows n'a aucun filet de secours.
// RadioStationImportStudio.exe (déjà présent à côté de main.js, cf. installer.nsi) expose deux
// sous-commandes CLI headless pour ça : --cd-toc <lecteur> et --cd-rip <lecteur> <piste> <sortie>.

const CD_READER_WIN = PLATFORM === 'win32' ? path.join(__dirname, 'RadioStationImportStudio.exe') : null;

function getTocWin32() {
  return new Promise((resolve) => {
    const drive = getCdDevice() || 'D:';
    execFile(CD_READER_WIN, ['--cd-toc', drive], { timeout: 15000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          // Remonte dans server.log (stderr de main.js est redirigé là par le tray C#,
          // cf. Program.cs#StartNodeServer) — avant ce correctif, un échec ici (lecteur
          // introuvable, TOC illisible...) était totalement silencieux : "CD non détecté"
          // sans aucune trace exploitable pour diagnostiquer à distance.
          console.error(`[CdReaderWin] --cd-toc ${drive} a échoué : ${(stderr || err.message || '').trim()}`);
          return resolve({ tracks: [], leadout: 0 });
        }
        try {
          const data = JSON.parse(stdout);
          resolve({ tracks: Array.isArray(data.tracks) ? data.tracks : [], leadout: data.leadout || 0 });
        } catch {
          console.error(`[CdReaderWin] --cd-toc ${drive} : réponse JSON invalide : ${String(stdout).slice(0, 200)}`);
          resolve({ tracks: [], leadout: 0 });
        }
      });
  });
}

function ripTrackWin32(trackNum, outPath) {
  return new Promise((resolve, reject) => {
    const drive = getCdDevice() || 'D:';
    execFile(CD_READER_WIN, ['--cd-rip', drive, String(trackNum), outPath], { timeout: 15 * 60000 }, // piste longue + lecteur lent
      (err, _stdout, stderr) => {
        if (err) return reject(new Error(`CdReaderWin (piste ${trackNum}) : ${(stderr || err.message).trim()}`));
        if (!fs.existsSync(outPath)) return reject(new Error(`CdReaderWin (piste ${trackNum}) : fichier de sortie manquant`));
        resolve();
      });
  });
}

// ============================================================
// macOS — volume monté (évite cdda:// qui déclenche Music)
// ============================================================
// Quand un CD audio est inséré sur macOS il se monte dans /Volumes/
// avec des fichiers .cdda. afconvert (outil natif) les convertit en WAV.

function findMacosCdVolume() {
  try {
    const vols = fs.readdirSync('/Volumes');
    for (const vol of vols) {
      const volPath = path.join('/Volumes', vol);
      try {
        const files = fs.readdirSync(volPath);
        const trackFiles = files
          .filter(f => f.toLowerCase().endsWith('.cdda'))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        if (trackFiles.length > 0) return { volumePath: volPath, trackFiles };
      } catch { /* volume non lisible */ }
    }
  } catch { /* /Volumes inaccessible */ }
  return null;
}

function ripTrackAfconvert(trackFilePath, outPath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('afconvert', ['-f', 'WAVE', '-d', 'LEI16@44100', trackFilePath, outPath]);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d; });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0 && fs.existsSync(outPath)) resolve();
      else reject(new Error(`afconvert exit ${code}: ${stderr.slice(-200)}`));
    });
  });
}

// ============================================================
// Lecture TOC via cdparanoia (Linux)
// ============================================================

function parseToc(output) {
  const tracks = [];
  for (const line of output.split('\n')) {
    const m = line.match(/^\s+(\d+)\.\s+\d+\s+\[\d+:\d+\.\d+\]\s+(\d+)/);
    if (m) {
      tracks.push({ number: parseInt(m[1], 10), offset: parseInt(m[2], 10) });
    }
  }
  const tm = output.match(/TOTAL\s+(\d+)/);
  // TOTAL = somme des durées, donc relative au début de la 1re piste (pas toujours 0)
  return { tracks, leadout: tm ? (tracks[0]?.offset || 0) + parseInt(tm[1], 10) : 0 };
}

const CDPARANOIA_MISSING = 'cdparanoia est requis pour lire les CD : sudo apt install cdparanoia';

function cdparanoiaArgs(...args) {
  const device = getCdDevice();
  return device ? ['-d', device, ...args] : args;
}

function getTocCdparanoia() {
  return new Promise(resolve => {
    // La table des matières est écrite sur stderr
    execFile('cdparanoia', cdparanoiaArgs('-Q'), { timeout: 15000 }, (err, stdout, stderr) => {
      if (err?.code === 'ENOENT') return resolve({ tracks: [], leadout: 0, error: CDPARANOIA_MISSING });
      resolve(parseToc(`${stdout || ''}\n${stderr || ''}`));
    });
  });
}

// MSF (MM:SS.FF avec point) → secteurs LBA absolu
function msfToLba(mm, ss, ff) { return (mm * 60 + ss) * 75 + ff; }

// Lecture TOC via drutil (macOS natif)
// Format observé macOS 14/15 : "    Session  1, Track  1:      00:03.00  2ch audio..."
//                               "    Lead-out:                  32:18.03"
// Formats anciens (≤12) aussi supportés via F1/F2/F3.
function getTocDrutil() {
  return new Promise(resolve => {
    exec('drutil toc 2>&1', { timeout: 10000 }, (_err, out) => {
      const text = out || '';
      const tracks = [];
      let leadout = 0;

      // drutil donne des positions absolues (piste 1 = secteur 150 = 00:02.00).
      // computeMbDiscId() attend des positions relatives (cdparanoia : piste 1 = 0).
      // On soustrait 150 pour aligner les deux représentations.
      const toRelative = abs => Math.max(0, abs - 150);

      for (const line of text.split('\n')) {
        // Format macOS 14/15 : "Session N, Track N:      MM:SS.FF ..."
        const fS = line.match(/Session\s+\d+,\s+Track\s+(\d+):\s+(\d+):(\d+)\.(\d+)/i);
        if (fS) {
          tracks.push({ number: parseInt(fS[1], 10), offset: toRelative(msfToLba(+fS[2], +fS[3], +fS[4])) });
          continue;
        }
        // Leadout macOS 14/15 : "Lead-out:      MM:SS.FF"
        const lfS = line.match(/[Ll]ead.?[Oo]ut:\s+(\d+):(\d+)\.(\d+)/);
        if (lfS) { leadout = toRelative(msfToLba(+lfS[1], +lfS[2], +lfS[3])); continue; }

        // F1 (≤12) : "1.  Type: ...  Start: 00:02:00 (150 sectors)" — positions absolues aussi
        const f1 = line.match(/^\s*(\d+)\.\s+.*Start:\s+[\d:]+\s+\(\s*(\d+)\s+sectors?\)/i);
        if (f1) { tracks.push({ number: +f1[1], offset: toRelative(+f1[2]) }); continue; }
        // F2 (≤12) : "1.  Type: ...  LBA: 150 ..."
        const f2 = line.match(/^\s*(\d+)\.\s+.*LBA:\s*(\d+)/i);
        if (f2) { tracks.push({ number: +f2[1], offset: toRelative(+f2[2]) }); continue; }

        // Leadout F1/F2
        const lf1 = line.match(/leadout.*Start:\s+[\d:]+\s+\(\s*(\d+)\s+sectors?\)/i);
        if (lf1) { leadout = toRelative(+lf1[1]); continue; }
        const lf2 = line.match(/leadout.*LBA:\s*(\d+)/i);
        if (lf2) { leadout = toRelative(+lf2[1]); }
      }

      resolve({ tracks, leadout });
    });
  });
}

// Périphérique CD macOS depuis drutil status ("Name: /dev/disk30" → "/dev/rdisk30")
// drutil écrit sur stderr → 2>&1 obligatoire. Ne pas mettre en cache null.
let _macosDeviceCache = { ts: 0, device: null };
function getMacosCdDevice() {
  if (_macosDeviceCache.device && Date.now() - _macosDeviceCache.ts < 30000)
    return _macosDeviceCache.device;
  let device = null;
  try {
    const out = execSync('drutil status 2>&1', { timeout: 5000, encoding: 'utf8' });
    const m = out.match(/Name:\s*(\/dev\/disk\d+)/);
    if (m) device = m[1].replace('/dev/disk', '/dev/rdisk');
  } catch { /* ignore */ }
  if (device) _macosDeviceCache = { ts: Date.now(), device };
  return device;
}

// Rip via dd + ffmpeg (offsets secteurs depuis TOC — pas de cdda://, pas de Music)
// ffmpeg bundlé n'a pas libcdio → cdda:// = "Protocol not found"
function ripTrackDd(device, startSector, sectorCount, outPath) {
  return new Promise((resolve, reject) => {
    const dd = spawn('dd', [`if=${device}`, 'bs=2352', `skip=${startSector}`, `count=${sectorCount}`]);
    // CDDA = PCM 16-bit little-endian (s16le), 44100Hz stéréo — s16be produit un bruit permanent
    const ff = spawn(FFMPEG, ['-y', '-f', 's16le', '-ar', '44100', '-ac', '2',
                               '-i', 'pipe:0', '-f', 'wav', outPath]);
    // Sans ce handler, un ffmpeg qui s'arrête tôt (EPIPE) faisait tomber tout le serveur.
    ff.stdin.on('error', () => { try { dd.kill(); } catch {} });
    dd.stdout.pipe(ff.stdin);
    dd.on('error', err => { try { ff.kill(); } catch {} reject(err); });
    ff.on('error', err => { try { dd.kill(); } catch {} reject(err); });
    let ffStderr = '';
    let ddStderr = '';
    dd.stderr.on('data', d => { ddStderr += d; });
    ff.stderr.on('data', d => { ffStderr += d; });
    const ddDone = new Promise(r => dd.on('close', r));
    ff.on('close', async code => {
      // Une erreur de lecture disque donne un WAV valide mais tronqué : ne pas l'accepter.
      const ddCode = await ddDone;
      if (ddCode !== 0) reject(new Error(`lecture CD interrompue (dd ${ddCode}) : ${ddStderr.slice(-300)}`));
      else if (code === 0 && fs.existsSync(outPath)) resolve();
      else reject(new Error(`dd|ffmpeg exit ${code}: ${ffStderr.slice(-300)}`));
    });
  });
}

// Détection CD macOS — volume monté en priorité, drutil en fallback
function checkCdMacos() {
  const cd = findMacosCdVolume();
  if (cd) return Promise.resolve({ cdDetected: true, trackCount: cd.trackFiles.length });

  return new Promise(resolve => {
    exec('drutil status 2>&1', { timeout: 8000 }, (_err, out) => {
      const text = out || '';
      if (/no media|no disc|empty|aucun/i.test(text) || !text.trim()) {
        return resolve({ cdDetected: false, trackCount: 0 });
      }
      const m = text.match(/(?:Number of )?[Tt]racks:\s*(\d+)/);
      const count = m ? parseInt(m[1], 10) : 1;
      resolve({ cdDetected: true, trackCount: count });
    });
  });
}

// Ferme Music avant tout accès CD sur macOS — sinon il garde la main sur le lecteur
function quitMusicIfRunning() {
  if (PLATFORM !== 'darwin') return Promise.resolve();
  return new Promise(resolve => {
    exec(
      "osascript -e 'tell application \"Music\" to if running then quit'",
      { timeout: 5000 },
      () => resolve()
    );
  });
}

async function getToc() {
  if (PLATFORM === 'darwin') {
    // 1. drutil toc — offsets exacts pour le disc ID MusicBrainz
    const toc = await getTocDrutil();
    if (toc.tracks.length > 0) return toc;

    // 2. Volume monté — compte les pistes depuis /Volumes
    const cd = findMacosCdVolume();
    if (cd) {
      // Offsets synthétiques (relatifs, comme cdparanoia) — disc ID approximatif
      const tracks = cd.trackFiles.map((_, i) => ({ number: i + 1, offset: i * 18000 }));
      return { tracks, leadout: tracks[tracks.length - 1].offset + 18000 };
    }
    return { tracks: [], leadout: 0 };
  }
  if (PLATFORM === 'win32') return getTocWin32();
  return getTocCdparanoia();
}

let _cdStatusCache = { ts: 0, data: null };

async function checkCd() {
  if (Date.now() - _cdStatusCache.ts < 8000 && _cdStatusCache.data) {
    return _cdStatusCache.data;
  }

  let result;
  if (PLATFORM === 'darwin') {
    result = await checkCdMacos();
  } else {
    const toc = await getToc();
    result = { cdDetected: toc.tracks.length > 0, trackCount: toc.tracks.length };
    if (toc.error) result.cdError = toc.error;
  }

  _cdStatusCache = { ts: Date.now(), data: result };
  return result;
}

// ============================================================
// Calcul du Disc ID MusicBrainz
// ============================================================

function computeMbDiscId(toc) {
  if (!toc.tracks.length) return null;

  const first = 1;
  const last = toc.tracks.length;
  const leadOut = toc.leadout + 150;

  let s = first.toString(16).toUpperCase().padStart(2, '0')
         + last.toString(16).toUpperCase().padStart(2, '0')
         + leadOut.toString(16).toUpperCase().padStart(8, '0');

  for (let i = 0; i < 99; i++) {
    const off = i < toc.tracks.length ? toc.tracks[i].offset + 150 : 0;
    s += off.toString(16).toUpperCase().padStart(8, '0');
  }

  return crypto.createHash('sha1')
    .update(s, 'ascii')
    .digest('base64')
    .replace(/\+/g, '.')
    .replace(/\//g, '_')
    .replace(/=/g, '-');
}

// ============================================================
// Lookup MusicBrainz
// ============================================================

let _lastMbReq = 0;

async function mbGet(apiPath) {
  const wait = 1200 - (Date.now() - _lastMbReq);
  if (wait > 0) await sleep(wait);
  _lastMbReq = Date.now();

  return new Promise(resolve => {
    const opts = {
      hostname: 'musicbrainz.org',
      path: `/ws/2${apiPath}`,
      headers: {
        'User-Agent': 'RadioStation-ImportStudio/1.0 (import-studio@radiostation.local)',
        'Accept': 'application/json',
      },
    };
    const req = https.get({ ...opts, timeout: 8000 }, res => {
      res.setEncoding('utf8'); // sinon un accent à cheval sur deux paquets est corrompu
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    // Hors ligne ou serveur muet : on importe sans métadonnées plutôt que de rester bloqué
    req.on('timeout', () => req.destroy());
  });
}

// « Queen feat. David Bowie » : tous les artistes crédités, avec leurs mots de liaison
function mbArtist(credit) {
  return (credit || []).map(c => (c.name || c.artist?.name || '') + (c.joinphrase || '')).join('').trim();
}

function parseMbRelease(data, discId) {
  const rel = data?.releases?.[0];
  if (!rel) return null;
  const media = rel.media || [];
  // Coffret : prendre le disque réellement inséré, pas systématiquement le CD 1
  const medium = media.find(m => (m.discs || []).some(d => d.id === discId)) || media[0];

  const albumArtist = mbArtist(rel['artist-credit']);
  const albumTitle = rel.title || '';
  const year = parseInt((rel.date || '').substring(0, 4), 10) || null;
  const tracks = (medium?.tracks || []).map((t, i) => ({
    number: i + 1,
    title: t.recording?.title || t.title || `Track ${i + 1}`,
    artist: mbArtist(t['artist-credit']) || mbArtist(t.recording?.['artist-credit']) || albumArtist,
    album: albumTitle,
    year,
    isrc: t.recording?.isrcs?.[0] || null,
    mbid: t.recording?.id || null,
  }));
  return { albumArtist, albumTitle, year, tracks };
}

async function lookupMb(discId) {
  if (!discId) return null;
  try {
    // artist-credits + isrcs : indispensables pour l'artiste de chaque piste (compilations)
    return parseMbRelease(await mbGet(`/discid/${discId}?inc=recordings+artist-credits+isrcs&fmt=json`), discId);
  } catch {
    return null;
  }
}

// ============================================================
// Vérification de mise à jour (GitHub releases, repo public — pas de token requis)
// ============================================================

const GITHUB_REPO = 'jduffas/radiostation-import-studio';
const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 6h — évite de solliciter l'API GitHub à
// chaque ouverture de menu (limite 60 req/h non-authentifiée par IP)

let _updateCache = { latestVersion: null, checkedAt: 0 };

function parseVersionParts(v) {
  return (v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
}

function isVersionNewer(candidate, reference) {
  const a = parseVersionParts(candidate);
  const b = parseVersionParts(reference);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

function fetchLatestReleaseVersion() {
  return new Promise(resolve => {
    const opts = {
      hostname: 'api.github.com',
      path: `/repos/${GITHUB_REPO}/releases/latest`,
      headers: {
        'User-Agent': 'RadioStation-ImportStudio',
        'Accept': 'application/vnd.github+json',
      },
      timeout: 5000,
    };
    const req = https.get(opts, res => {
      let d = '';
      res.on('data', c => { d += c; });
      res.on('end', () => {
        try {
          const tag = JSON.parse(d).tag_name || '';
          resolve(tag.replace(/^v/, '') || null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// `force` bypasse le cache (déclenché par le menu "Vérifier la mise à jour" des 3 trays) ; sans
// `force`, sert le cache si < 6h (vérification automatique en arrière-plan, cf. setInterval plus
// bas) — un échec réseau ponctuel ne doit pas effacer la dernière version connue.
async function checkForUpdates(force = false) {
  const now = Date.now();
  if (!force && _updateCache.latestVersion && now - _updateCache.checkedAt < UPDATE_CHECK_TTL_MS) {
    return _updateCache;
  }
  const version = await fetchLatestReleaseVersion();
  if (version) {
    _updateCache = { latestVersion: version, checkedAt: now };
  } else if (force) {
    _updateCache = { ..._updateCache, checkedAt: now };
  }
  return _updateCache;
}

checkForUpdates(); // vérification au démarrage
setInterval(() => { checkForUpdates(); }, UPDATE_CHECK_TTL_MS);

// ============================================================
// Rip des pistes
// ============================================================

function ripTrackCdparanoia(trackNum, outPath, fast = false) {
  return new Promise((resolve, reject) => {
    // -Z : désactive toute la correction d'erreur/jitter (paranoia off) — lecture brute,
    // nettement plus rapide mais sans protection sur CD rayés/anciens. Réglage utilisateur
    // (settings.fast_rip_enabled), désactivé par défaut.
    const args = cdparanoiaArgs(...(fast ? ['-Z'] : []), String(trackNum), outPath);
    const proc = spawn('cdparanoia', args);
    let stderr = '';
    // cdparanoia écrit sa progression en continu : ne garder que la fin
    proc.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
    proc.on('error', e => reject(e.code === 'ENOENT' ? new Error(CDPARANOIA_MISSING) : e));
    proc.on('close', code => {
      if (code === 0 && fs.existsSync(outPath)) resolve();
      else reject(new Error(`cdparanoia exit ${code}: ${stderr.slice(-300)}`));
    });
  });
}

async function ripTrack(trackNum, outPath, toc = null) {
  if (PLATFORM === 'darwin') {
    // Essai 1 : volume monté /Volumes (afconvert, pas de cdda://)
    const cd = findMacosCdVolume();
    if (cd) {
      const trackFile = cd.trackFiles[trackNum - 1];
      if (trackFile) {
        try { return await ripTrackAfconvert(path.join(cd.volumePath, trackFile), outPath); }
        catch { /* essai suivant */ }
      }
    }
    // Essai 2 : dd + ffmpeg depuis /dev/rdiskN avec offsets TOC (pas de cdda://)
    const device = getMacosCdDevice();
    if (device && toc && toc.tracks.length > 0) {
      const track = toc.tracks[trackNum - 1];
      const next  = toc.tracks[trackNum]; // index = trackNum (1-based → idx trackNum)
      if (track) {
        // offset stocké en relatif (cdparanoia-compatible) → absolu pour dd
        const start = track.offset + 150;
        const count = (next ? next.offset : toc.leadout) - track.offset;
        if (count > 0) {
          try { return await ripTrackDd(device, start, count, outPath); }
          catch { /* essai suivant */ }
        }
      }
    }
    throw new Error(`Impossible de lire la piste ${trackNum} — device: ${device || 'non trouvé'}`);
  }

  // Windows — IOCTL bruts (CdReaderWin), aucun fallback ffmpeg possible (cdda:// non supporté)
  if (PLATFORM === 'win32') {
    return ripTrackWin32(trackNum, outPath);
  }

  // Linux — cdparanoia, seul lecteur possible (aucun build ffmpeg-static ne lit les CD)
  return ripTrackCdparanoia(trackNum, outPath, !!loadSettings().fast_rip_enabled);
}

// ============================================================
// Upload vers le backend RadioStation
// ============================================================

// Un titre comme « "Heroes" » cassait l'en-tête : même échappement que les navigateurs.
function escapeMultipartName(name) {
  return String(name).replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
}

// Décrit le corps multipart sans charger l'audio : un CD entier (~700 Mo) lu en mémoire puis
// concaténé demandait plus d'1,4 Go.
function buildMultipart(files, metadataJson) {
  const boundary = `RipBound${crypto.randomBytes(12).toString('hex')}`;
  const segments = [Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${metadataJson}\r\n`
  )];
  for (const { name, filePath } of files) {
    segments.push(
      Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="${escapeMultipartName(name)}"\r\n` +
        `Content-Type: audio/wav\r\n\r\n`
      ),
      { filePath, size: fs.statSync(filePath).size },
      Buffer.from('\r\n'),
    );
  }
  segments.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    length: segments.reduce((n, seg) => n + (Buffer.isBuffer(seg) ? seg.length : seg.size), 0),
    contentType: `multipart/form-data; boundary=${boundary}`,
    async *stream() {
      for (const seg of segments) {
        if (Buffer.isBuffer(seg)) yield seg;
        else yield* fs.createReadStream(seg.filePath);
      }
    },
  };
}

// Appel serveur-à-serveur vers RadioStation — PAS une requête navigateur : évite tout souci de
// CORS entre la page locale et un backend dont CORS_ORIGINS est restrictif. `body` : chaîne ou
// itérable asynchrone (envoi en flux). `timeout` : inactivité réseau max.
function backendRequest(backendUrl, authToken, method, backendPath, { body, headers = {}, timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(backendPath, backendUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method,
      timeout,
      headers: { ...headers, ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
    }, res => {
      res.setEncoding('utf8');
      let d = '';
      res.on('data', c => { d += c; });
      res.on('error', reject);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(d); } catch { /* réponse non JSON */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && parsed !== null) return resolve(parsed);
        const detail = parsed?.detail;
        reject(new Error(detail
          ? (typeof detail === 'string' ? detail : JSON.stringify(detail)) // 422 FastAPI = tableau
          : `HTTP ${res.statusCode}: ${d.slice(0, 200)}`));
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('RadioStation ne répond pas (délai dépassé)')));
    if (body && typeof body !== 'string') pipeline(body, req).catch(reject);
    else req.end(body);
  });
}

function uploadToBackend(backendUrl, authToken, files, metaArr) {
  const mp = buildMultipart(files, JSON.stringify(metaArr));
  return backendRequest(backendUrl, authToken, 'POST', '/api/importer/upload-with-metadata', {
    body: mp.stream(),
    headers: { 'Content-Type': mp.contentType, 'Content-Length': mp.length },
    timeout: 10 * 60000, // le backend peut analyser longuement après réception
  });
}

// backendPath paramétrable : titre / jingle / spot / promo
function proxyImportToBackend(backendUrl, authToken, payload, backendPath = '/api/importer/import') {
  const body = JSON.stringify(payload);
  return backendRequest(backendUrl, authToken, 'POST', backendPath, {
    body,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  });
}

// Allowlist de chemins backend dans les routes appelantes (pas de proxy générique).
function proxyGetFromBackend(backendUrl, authToken, backendPath) {
  return backendRequest(backendUrl, authToken, 'GET', backendPath, { timeout: 30000 });
}

// ============================================================
// Cache TOC — lu une fois et réutilisé pour le rip
// ============================================================

let _tocCache = null; // { toc, mbData, discId }

// La table des matières est relue à chaque fois (quelques secondes au plus) : la réutiliser
// pendant plusieurs minutes attribuait les titres et positions du CD précédent au suivant.
// Seule la réponse MusicBrainz est conservée, tant que c'est le même disque.
async function getTocWithMb() {
  const toc = await getToc();
  if (!toc.tracks.length) {
    _tocCache = null;
    if (toc.error) throw new Error(toc.error);
    return null;
  }
  const discId = computeMbDiscId(toc);
  const mbData = _tocCache?.discId === discId && _tocCache.mbData ? _tocCache.mbData : await lookupMb(discId);
  _tocCache = { toc, mbData, discId };
  return _tocCache;
}

// ============================================================
// Workflow principal
// ============================================================

// Sans réglage explicite, ffmpeg réencode mp3/aac à 128 kbit/s : chaque coupe, montage ou
// normalisation dégradait nettement le fichier. Mêmes réglages que le backend
// (audio_normalize.py::_CODEC_ARGS), AAC aligné sur /files/convert.
const OUTPUT_CODEC_ARGS = {
  '.mp3': ['-c:a', 'libmp3lame', '-q:a', '2'],
  '.flac': ['-c:a', 'flac'],
  '.wav': ['-c:a', 'pcm_s16le'],
  '.ogg': ['-c:a', 'libvorbis', '-q:a', '6'],
  '.m4a': ['-c:a', 'aac', '-b:a', '256k'],
  '.aac': ['-c:a', 'aac', '-b:a', '256k'],
};
function outputCodecArgs(ext) { return OUTPUT_CODEC_ARGS[ext.toLowerCase()] || []; }

// ---- Coupe physique locale (silence/déchet en tête/queue, Phase 2b) ----
// Appelé une seule fois par piste, avant confirmation d'upload — start_ms/end_ms sont des
// positions absolues dans le fichier rippé ORIGINAL (pas relatives à un appel /trim précédent).
function trimWavFile(filePath, startMs, endMs) {
  return new Promise((resolve, reject) => {
    // Le fichier temporaire garde l'extension d'origine (pas de suffixe .tmp) : ffmpeg
    // détermine le muxer de sortie depuis l'extension du chemin — un ".tmp" fait échouer
    // "Unable to find a suitable output format" quel que soit le format source (bug réel
    // trouvé et corrigé lors de la généralisation Phase 4 aux fichiers locaux).
    const ext = path.extname(filePath); // peut être '' (fichier sans extension)
    const base = ext ? filePath.slice(0, -ext.length) : filePath;
    const tmpOut = `${base}.trim-${Date.now()}${ext}`;
    // start_ms/end_ms sont des positions ABSOLUES dans le fichier original (doc ci-dessus,
    // et confirmé par la façon dont local-ui/app.js calcule trimStart/trimEnd depuis la
    // waveform complète). Bug réel trouvé et corrigé (Phase 4) : `-ss` posé en option
    // D'ENTRÉE (avant -i) réinitialise la base de temps en sortie — un `-to` posé ensuite
    // en option de sortie est alors mesuré depuis ce nouveau zéro (le point de seek), pas
    // depuis le début du fichier original, ce qui coupait bien plus tard que demandé
    // (vérifié réellement : `-ss 1.5 -i in -to 6.5` produit 6.5s de sortie, pas 5.0s).
    // Fix : `-t` (durée depuis le seek) au lieu de `-to` (position absolue erronée ici).
    const args = ['-y'];
    if (startMs > 0) args.push('-ss', (startMs / 1000).toFixed(3));
    args.push('-i', filePath);
    if (endMs != null && endMs > startMs) {
      args.push('-t', ((endMs - startMs) / 1000).toFixed(3));
    }
    args.push(...outputCodecArgs(ext), tmpOut);

    const proc = spawn(FFMPEG, args);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', (e) => {
      try { fs.unlinkSync(tmpOut); } catch { /* rien à nettoyer */ }
      reject(e);
    });
    proc.on('close', (code) => {
      if (code !== 0 || !fs.existsSync(tmpOut)) {
        try { fs.unlinkSync(tmpOut); } catch { /* rien à nettoyer */ }
        reject(new Error(`ffmpeg trim exit ${code}: ${stderr.slice(-300)}`));
        return;
      }
      try {
        fs.renameSync(tmpOut, filePath);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });
}

// { duration (s), sampleRate } lus dans l'en-tête affiché par ffmpeg (sans sortie, il quitte
// en erreur : normal). Champs null si illisible.
function probeAudio(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-hide_banner', '-i', filePath]);
    let out = '';
    proc.stderr.on('data', d => { out += d.toString(); });
    proc.on('error', () => resolve({ duration: null, sampleRate: null }));
    proc.on('close', () => {
      const d = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(out);
      const sr = /Audio:.*?(\d+) Hz/.exec(out);
      resolve({
        duration: d ? +d[1] * 3600 + +d[2] * 60 + parseFloat(d[3]) : null,
        sampleRate: sr ? +sr[1] : null,
      });
    });
  });
}

async function probeLocalDurationSeconds(filePath) {
  return (await probeAudio(filePath)).duration;
}

// ============================================================
// Édition audio complète (éditeur unifié v1.7) — montage (coupes internes) + volume +
// fondus d'entrée/sortie à courbe paramétrable, appliqués en UNE passe ffmpeg.
// Même sémantique de segments que l'Éditeur Audio Serveur du backend
// (app/services/audio_editor.py::build_filter_complex) : atrim/asetpts par plage
// conservée puis concat, avec en plus volume global et afade curve= en sortie.
// ============================================================

// Courbes afade autorisées (sous-ensemble stable de ffmpeg, toutes versions ≥ 3.x) :
// tri = linéaire, qsin = sinus doux, esin = sinus accentué, exp = exponentiel, log = logarithmique.
const AFADE_CURVES = new Set(['tri', 'qsin', 'esin', 'exp', 'log']);

/**
 * Normalise un payload d'édition (/trim, /files/trim) en plages conservées + effets.
 * start_ms/end_ms : bornes globales (coupe tête/queue, comme avant) ; cuts : passages
 * INTERNES à supprimer [{start_ms,end_ms}] ; volume_db ; fade_in_ms/fade_out_ms +
 * fade_in_curve/fade_out_curve. Toutes les positions sont ABSOLUES dans le fichier courant.
 *
 * @returns {{keepRanges:Array<{startMs:number,endMs:number}>, volumeDb:number,
 *            fadeInMs:number, fadeInCurve:string, fadeOutMs:number, fadeOutCurve:string,
 *            needsFull:boolean, keptDurationMs:number}}
 */
function normalizeEditPayload(payload, totalDurationMs) {
  const startMs = Math.max(0, Number(payload.start_ms) || 0);
  const endMs = payload.end_ms != null
    ? Math.min(Number(payload.end_ms), totalDurationMs)
    : totalDurationMs;
  if (!(endMs > startMs)) throw new Error('Bornes de coupe invalides');

  // Coupes internes : rognées aux bornes globales, triées, fusionnées si chevauchement.
  const rawCuts = Array.isArray(payload.cuts) ? payload.cuts : [];
  const cuts = [];
  for (const c of rawCuts) {
    const cs = Math.max(startMs, Number(c?.start_ms) || 0);
    const ce = Math.min(endMs, Number(c?.end_ms) || 0);
    if (ce - cs >= 10) cuts.push({ startMs: cs, endMs: ce });
  }
  cuts.sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const c of cuts) {
    const last = merged[merged.length - 1];
    if (last && c.startMs <= last.endMs) last.endMs = Math.max(last.endMs, c.endMs);
    else merged.push({ ...c });
  }

  // Plages conservées = complément des coupes dans [startMs, endMs].
  const keepRanges = [];
  let cursor = startMs;
  for (const c of merged) {
    if (c.startMs - cursor >= 10) keepRanges.push({ startMs: cursor, endMs: c.startMs });
    cursor = Math.max(cursor, c.endMs);
  }
  if (endMs - cursor >= 10) keepRanges.push({ startMs: cursor, endMs });
  if (!keepRanges.length) throw new Error('Aucun passage conservé après montage');

  const keptDurationMs = keepRanges.reduce((s, r) => s + (r.endMs - r.startMs), 0);

  const volumeDb = Math.max(-24, Math.min(24, Number(payload.volume_db) || 0));
  const clampFade = (v) => Math.max(0, Math.min(30000, Math.round(Number(v) || 0)));
  const fadeInMs = clampFade(payload.fade_in_ms);
  const fadeOutMs = clampFade(payload.fade_out_ms);
  const curve = (v) => (AFADE_CURVES.has(String(v)) ? String(v) : 'tri');

  // Courbe d'automation de volume (v1.9) : points {time_ms, db} exprimés dans la timeline
  // du fichier FINAL (le client remappe via toFinal avant envoi, comme les cue points).
  // Tri + clamp dB [-60, +12] + fusion des points à moins de 1 ms (pente infinie sinon).
  const rawPoints = Array.isArray(payload.volume_points) ? payload.volume_points : [];
  const volumePoints = [];
  for (const p of rawPoints) {
    const timeMs = Math.max(0, Math.round(Number(p?.time_ms) || 0));
    const db = Math.max(-60, Math.min(12, Number(p?.db) || 0));
    volumePoints.push({ timeMs, db });
  }
  volumePoints.sort((a, b) => a.timeMs - b.timeMs);
  const dedupedPoints = volumePoints.filter((p, i) => i === 0 || p.timeMs - volumePoints[i - 1].timeMs >= 1);

  return {
    keepRanges,
    volumeDb,
    fadeInMs,
    fadeInCurve: curve(payload.fade_in_curve),
    fadeOutMs,
    fadeOutCurve: curve(payload.fade_out_curve),
    volumePoints: dedupedPoints,
    keptDurationMs,
    // false = simple coupe tête/queue → trimWavFile (chemin historique) suffit.
    needsFull: merged.length > 0 || Math.abs(volumeDb) > 0.01 || fadeInMs > 0 || fadeOutMs > 0
      || dedupedPoints.length > 0,
  };
}

/**
 * Expression FFmpeg de gain linéaire par morceaux pour `volume=volume='EXPR':eval=frame`
 * — port de backend/app/services/audio_editor.py::build_volume_filter_expr (mêmes règles :
 * constant avant le premier point et après le dernier). Les virgules de if(...) sont
 * protégées par les quotes simples dans le filtergraph.
 */
function buildVolumeExpr(points) {
  if (!points.length) return '1.0';
  const gains = points.map(p => [p.timeMs / 1000, Math.pow(10, p.db / 20)]);
  if (gains.length === 1) return gains[0][1].toFixed(6);
  let expr = gains[gains.length - 1][1].toFixed(6);
  for (let i = gains.length - 1; i > 0; i--) {
    const [t0, g0] = gains[i - 1];
    const [t1, g1] = gains[i];
    const slope = (g1 - g0) / (t1 - t0);
    expr = `if(lt(t,${t1.toFixed(3)}),(${g0.toFixed(6)}+${slope.toFixed(6)}*(t-${t0.toFixed(3)})),${expr})`;
  }
  return `if(lt(t,${gains[0][0].toFixed(3)}),${gains[0][1].toFixed(6)},${expr})`;
}

/**
 * true si le payload demande plus qu'une coupe tête/queue (montage interne, volume ou
 * fondu) — décidé AVANT la sonde de durée : un échec de sonde ne doit jamais faire retomber
 * silencieusement sur trimWavFile en ignorant les effets demandés.
 */
function editNeedsFullPass(payload) {
  return (Array.isArray(payload.cuts) && payload.cuts.length > 0)
    || (Array.isArray(payload.volume_points) && payload.volume_points.length > 0)
    || Math.abs(Number(payload.volume_db) || 0) > 0.01
    || (Number(payload.fade_in_ms) || 0) > 0
    || (Number(payload.fade_out_ms) || 0) > 0;
}

/** Construit la chaîne -filter_complex (sortie [out]) pour une édition normalisée. */
function buildEditFilter(edit) {
  const n = edit.keepRanges.length;
  const parts = [];

  const post = [];
  if (Math.abs(edit.volumeDb) > 0.01) post.push(`volume=${edit.volumeDb.toFixed(2)}dB`);
  if (edit.volumePoints && edit.volumePoints.length > 0) {
    // L'ordre volume/afade est indifférent (gains multiplicatifs par échantillon).
    post.push(`volume=volume='${buildVolumeExpr(edit.volumePoints)}':eval=frame`);
  }
  if (edit.fadeInMs > 0) {
    post.push(`afade=t=in:st=0:d=${(edit.fadeInMs / 1000).toFixed(3)}:curve=${edit.fadeInCurve}`);
  }
  if (edit.fadeOutMs > 0) {
    const st = Math.max(0, (edit.keptDurationMs - edit.fadeOutMs) / 1000);
    post.push(`afade=t=out:st=${st.toFixed(3)}:d=${(edit.fadeOutMs / 1000).toFixed(3)}:curve=${edit.fadeOutCurve}`);
  }

  const segChain = (r) =>
    `atrim=start=${(r.startMs / 1000).toFixed(3)}:end=${(r.endMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS`;

  if (n === 1) {
    // Pas de concat=n=1 (échoue sur certaines versions ffmpeg — même garde que le backend).
    const chain = [segChain(edit.keepRanges[0]), ...post].join(',');
    return `[0:a]${chain}[out]`;
  }

  const splitLabels = edit.keepRanges.map((_, i) => `[in${i}]`).join('');
  parts.push(`[0:a]asplit=${n}${splitLabels}`);
  edit.keepRanges.forEach((r, i) => parts.push(`[in${i}]${segChain(r)}[seg${i}]`));
  const concatInputs = edit.keepRanges.map((_, i) => `[seg${i}]`).join('');
  if (post.length) {
    parts.push(`${concatInputs}concat=n=${n}:v=0:a=1[cat]`);
    parts.push(`[cat]${post.join(',')}[out]`);
  } else {
    parts.push(`${concatInputs}concat=n=${n}:v=0:a=1[out]`);
  }
  return parts.join(';');
}

/**
 * Applique une édition complète (montage/volume/fondus) sur place, comme trimWavFile :
 * fichier temporaire avec la même extension (le muxer de sortie ffmpeg en dépend) puis
 * remplacement atomique. Ré-encode selon l'extension (WAV rippés → pcm par défaut ffmpeg).
 */
async function applyAudioEdit(filePath, payload) {
  const durationSeconds = await probeLocalDurationSeconds(filePath);
  if (!durationSeconds) throw new Error('Durée du fichier indéterminable');
  const edit = normalizeEditPayload(payload, Math.round(durationSeconds * 1000));
  const filter = buildEditFilter(edit);

  const ext = path.extname(filePath);
  const base = ext ? filePath.slice(0, -ext.length) : filePath;
  const tmpOut = `${base}.edit-${Date.now()}${ext}`;
  try {
    await runFfmpeg(['-y', '-i', filePath, '-filter_complex', filter, '-map', '[out]', ...outputCodecArgs(ext), tmpOut]);
    fs.renameSync(tmpOut, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmpOut); } catch { /* rien à nettoyer */ }
    throw e;
  }
}

// ============================================================
// Import de fichiers locaux hors CD (Phase 4) — conversion, coupe, détection de cue
// points, analyse loudness/energy/start-end type. BPM et tonalité restent calculés
// côté webview (aubiojs, local-ui/app.js) : aucun round-trip HTTP pour ces deux-là.
// ============================================================

const NULL_OUTPUT = PLATFORM === 'win32' ? 'NUL' : '/dev/null';

// file_id -> { dir, filePath, ext, originalName, convertedPath }
const _localFiles = new Map();

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Parseur multipart/form-data minimal (pas de dépendance ajoutée) — suffisant pour un
// upload venant du `fetch(FormData)` de local-ui (boundary aléatoire du navigateur, jamais
// présent dans les octets audio eux-mêmes).
function parseMultipart(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  const boundary = m ? (m[1] || m[2]).trim() : null;
  if (!boundary) return [];
  const boundaryBuf = Buffer.from(`--${boundary}`);
  const parts = [];
  let start = buffer.indexOf(boundaryBuf);
  while (start !== -1) {
    const next = buffer.indexOf(boundaryBuf, start + boundaryBuf.length);
    if (next === -1) break;
    let chunk = buffer.slice(start + boundaryBuf.length, next);
    if (chunk.slice(-2).toString('latin1') === '\r\n') chunk = chunk.slice(0, -2);
    const headerEnd = chunk.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headerStr = chunk.slice(0, headerEnd).toString('utf8');
      const body = chunk.slice(headerEnd + 4);
      const nameMatch = /name="([^"]*)"/.exec(headerStr);
      const filenameMatch = /filename="([^"]*)"/.exec(headerStr);
      parts.push({ name: nameMatch ? nameMatch[1] : null, filename: filenameMatch ? filenameMatch[1] : null, data: body });
    }
    start = next;
  }
  return parts;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-300)}`));
      else resolve();
    });
  });
}

// Port de app/routers/importer.py::parse_filename (backend) — mêmes heuristiques
// "Artiste - Titre" / "Artiste_Titre".
function parseFilenameTitleArtist(filename) {
  const name = filename.replace(/\.[^/.]+$/, '');
  if (name.includes(' - ')) {
    const idx = name.indexOf(' - ');
    return { artist: name.slice(0, idx).trim(), title: name.slice(idx + 3).trim() };
  }
  if (name.includes('_') && !name.includes(' ')) {
    const idx = name.indexOf('_');
    return { artist: name.slice(0, idx).trim(), title: name.slice(idx + 1).trim() };
  }
  return { title: name.trim(), artist: '' };
}

// Port de audio_analysis.py::_get_volume_stats (ffmpeg volumedetect sur un segment).
function getVolumeStats(filePath, { startOffset, duration } = {}) {
  return new Promise((resolve) => {
    const args = ['-y'];
    if (startOffset != null && startOffset < 0) args.push('-sseof', String(startOffset), '-i', filePath);
    else if (startOffset != null && startOffset > 0) args.push('-ss', String(startOffset), '-i', filePath);
    else args.push('-i', filePath);
    if (duration != null) args.push('-t', String(duration));
    args.push('-af', 'volumedetect', '-f', 'null', NULL_OUTPUT);

    const proc = spawn(FFMPEG, args);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const meanM = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
      const maxM = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
      if (!meanM) return resolve(null);
      resolve({ mean: parseFloat(meanM[1]), max: maxM ? parseFloat(maxM[1]) : null });
    });
  });
}

// Port de audio_analysis.py::_detect_loudness_lufs (ffmpeg ebur128).
function detectLoudnessLufs(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-i', filePath, '-filter_complex', 'ebur128=peak=true', '-f', 'null', NULL_OUTPUT]);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      // Ne lire QUE le "I:" du bloc "Summary" final ("Integrated loudness:\n    I: X LUFS"),
      // JAMAIS les lignes "I:" par bloc affichées pendant l'analyse (une par ~100ms, valeur
      // CUMULATIVE pas encore convergée en début de fichier). ⚠️ Cette fonction prétendait
      // à tort être un "port fidèle" du backend : elle avait gardé l'ANCIENNE regex
      // ligne-par-ligne que audio_analysis.py::_detect_loudness_lufs a corrigée depuis (cf.
      // mémoire normalize_editors_lufs_feature "Bug 2") — jamais reportée ici. Sur un titre
      // avec une intro quasi silencieuse, la valeur retenue pouvait être fausse de PLUSIEURS
      // DIZAINES de LU (mesuré : -44.7 annoncé au lieu de -15.7 réel sur une fixture de
      // test), le gain de normalisation auto saturant alors au clamp ±24 dB — pas un simple
      // écart de mesure de <1 dB comme les autres bugs déjà documentés dans ce fichier.
      // DERNIER résumé : ffmpeg 6.0 (celui livré avec l'app) en affiche deux, le premier vide
      // (-70 LUFS) — lire le premier donnait « aucune mesure » à chaque fois.
      const m = [...stderr.matchAll(/Integrated loudness:\s*\n\s*I:\s*([-\d.]+)\s*LUFS/g)].pop();
      if (m) {
        const lufs = parseFloat(m[1]);
        if (lufs >= -60 && lufs <= 0) return resolve(Math.round(lufs * 10) / 10);
      }
      resolve(null);
    });
  });
}

// Normalisation automatique à l'import — réglage local à l'app (`normalize_on_import_enabled`,
// indépendant du réglage équivalent côté site : pas d'appairage réseau garanti au lancement).
const AUTO_NORMALIZE_TARGET_LUFS = -14;
const AUTO_NORMALIZE_TRUE_PEAK_DBTP = -1.0; // même seuil anti-écrêtage que le reste du code (peak+gain <= -1 dBFS)
const AUTO_NORMALIZE_SKIP_THRESHOLD_DB = 0.5;

// Mesure ebur128+loudnorm (1re passe, `print_format=json`) — nécessaire pour la 2e passe
// (measured_I/TP/LRA/thresh + offset repris tels quels, cf. doc ffmpeg loudnorm : réutiliser
// SES PROPRES mesures, pas une mesure ebur128 indépendante, sous peine d'incohérence).
function measureLoudnorm(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, [
      '-i', filePath, '-af',
      `loudnorm=I=${AUTO_NORMALIZE_TARGET_LUFS}:TP=${AUTO_NORMALIZE_TRUE_PEAK_DBTP}:LRA=11:print_format=json`,
      '-f', 'null', NULL_OUTPUT,
    ]);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const start = stderr.indexOf('{');
      const end = stderr.lastIndexOf('}');
      if (start === -1 || end === -1) return resolve(null);
      try {
        const j = JSON.parse(stderr.slice(start, end + 1));
        const inputI = parseFloat(j.input_i);
        if (!Number.isFinite(inputI) || inputI < -70 || inputI > 0) return resolve(null);
        resolve(j);
      } catch { resolve(null); }
    });
  });
}

// Cibles pour lesquelles loudnorm reste un simple gain constant : le gain est plafonné par la
// marge de crête (le titre reste alors un peu sous -14 LUFS) et LRA suit celle du titre.
function linearLoudnormTargets(measured) {
  const inputI = parseFloat(measured.input_i);
  const headroom = AUTO_NORMALIZE_TRUE_PEAK_DBTP - parseFloat(measured.input_tp);
  const wanted = AUTO_NORMALIZE_TARGET_LUFS - inputI;
  // 0.05 dB de marge : loudnorm compare avec des mesures arrondies au centième. Titre déjà
  // au-dessus de la crête cible et trop faible : on n'y touche pas (gain 0).
  const gain = wanted > 0 ? Math.max(0, Math.min(wanted, headroom - 0.05)) : Math.min(wanted, headroom - 0.05);
  return {
    targetI: Math.max(-70, inputI + gain),
    targetLra: Math.min(50, Math.max(11, Math.ceil(parseFloat(measured.input_lra) || 0) + 1)),
  };
}

// Retourne la loudness_lufs RÉELLE du fichier tel qu'il est stocké après cet appel — que le
// gain ait été appliqué ou skippé (déjà proche de la cible). `null` signifie spécifiquement
// "aucune mesure disponible" (échec ffmpeg), jamais "rien à faire".
//
// ⚠️ Historique de cette fonction (3 bugs trouvés le même jour, signalés par l'utilisateur —
// écarts +0.8 puis +1.1 dB persistants malgré les 2 premiers correctifs) :
// 1. Le skip (gain déjà négligeable) renvoyait `null` au lieu de la mesure réelle, privant
//    l'éditeur de toute mesure serveur pour décider d'ignorer un résidu de remesure client.
// 2. `detectLoudnessLufs` lisait une valeur ebur128 TRANSITOIRE (résumé pas encore convergé)
//    au lieu du résumé final — écarts pouvant atteindre plusieurs dizaines de LU sur une
//    intro calme.
// 3. (CE fix) Même avec 1+2 corrigés, un simple gain constant (`volume=XdB`) + réencodage à
//    perte (mp3/aac/ogg, le cas courant) ne retombe PAS sur la cible avec une précision
//    fiable — mesuré ~0.7 dB de résidu sur une fixture mp3 réelle, MÊME en connaissant le
//    gain exact nécessaire. Une boucle de passes correctives successives NE CONVERGE PAS
//    (testé : chaque réencodage mp3 introduit son propre bruit de mesure du même ordre que
//    la correction recherchée — la boucle "chasse du bruit" au lieu de converger, avec en
//    prime une dégradation de génération en génération pour rien). Fix : `loudnorm` 2 passes
//    ffmpeg (measure puis apply avec les valeurs mesurées, `linear=true` = gain constant,
//    PAS de compression dynamique) — mesuré ~0.2 dB de résidu en UNE seule passe d'écriture
//    sur la même fixture (vs ~0.7 dB avec `volume=XdB` en une passe). `TP` (true peak,
//    suréchantillonné) remplace le cap anti-écrêtage manuel basé sur `astats` (peak simple
//    échantillon).
// 4. `linear=true` ne réduit PAS le gain si la cible TP est dépassée (ni si la dynamique du
//    titre excède LRA) : ffmpeg bascule alors en compression dynamique ET sort en 192 kHz.
//    linearLoudnormTargets() choisit des cibles qui garantissent le mode linéaire.
async function performAutoNormalize(filePath) {
  try {
    const measured = await measureLoudnorm(filePath);
    if (!measured) return null;
    const inputI = parseFloat(measured.input_i);
    if (Math.abs(inputI - AUTO_NORMALIZE_TARGET_LUFS) < AUTO_NORMALIZE_SKIP_THRESHOLD_DB) return Math.round(inputI * 10) / 10;

    const ext = path.extname(filePath);
    const base = ext ? filePath.slice(0, -ext.length) : filePath;
    const tmpOut = `${base}.normalize-${Date.now()}${ext}`;
    const { targetI, targetLra } = linearLoudnormTargets(measured);
    if (Math.abs(inputI - targetI) < AUTO_NORMALIZE_SKIP_THRESHOLD_DB) return Math.round(inputI * 10) / 10;
    const { sampleRate } = await probeAudio(filePath);
    const filter = `loudnorm=I=${targetI.toFixed(2)}:TP=${AUTO_NORMALIZE_TRUE_PEAK_DBTP}:LRA=${targetLra.toFixed(2)}:` +
      `measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:` +
      `measured_thresh=${measured.input_thresh}:offset=0:linear=true`;
    try {
      const rateArgs = sampleRate ? ['-ar', String(sampleRate)] : [];
      await runFfmpeg(['-y', '-i', filePath, '-af', filter, ...rateArgs, ...outputCodecArgs(ext), tmpOut]);
      fs.renameSync(tmpOut, filePath);
    } catch (e) {
      try { fs.unlinkSync(tmpOut); } catch { /* rien à nettoyer */ }
      throw e;
    }
    // Remesure indépendante (ebur128 simple, PAS loudnorm) du fichier tel qu'écrit sur
    // disque — source de vérité pour la valeur reportée à l'éditeur, ne fait pas confiance
    // à la prédiction `output_i` de loudnorm.
    return await detectLoudnessLufs(filePath);
  } catch (e) {
    console.error('[autoNormalize]', e.message);
    return null;
  }
}

// Port de audio_analysis.py::_detect_energy (calibrage RMS moyen → échelle 1-5).
function detectEnergyFromMean(meanDb) {
  if (meanDb == null) return null;
  if (meanDb > -8) return 5;
  if (meanDb > -14) return 4;
  if (meanDb > -20) return 3;
  if (meanDb > -26) return 2;
  return 1;
}

// Port de audio_analysis.py::_detect_end_type.
async function detectEndType(filePath) {
  const statsGlobal = await getVolumeStats(filePath);
  if (!statsGlobal) return null;
  const [last5, last1] = await Promise.all([
    getVolumeStats(filePath, { startOffset: -5.0 }),
    getVolumeStats(filePath, { startOffset: -1.0 }),
  ]);
  if (!last5 || !last1) return 'sustain';
  const drop5 = statsGlobal.mean - last5.mean;
  const drop1 = statsGlobal.mean - last1.mean;
  if (drop1 > 25) return drop5 > 8 ? 'fade' : 'cold';
  if (drop1 > 10) return 'fade';
  return 'sustain';
}

// Port de audio_analysis.py::_detect_start_type.
async function detectStartType(filePath, cueInSeconds = 0) {
  const statsGlobal = await getVolumeStats(filePath);
  if (!statsGlobal) return null;
  const startOffset = cueInSeconds > 0 ? cueInSeconds : undefined;
  const [first2, first5] = await Promise.all([
    getVolumeStats(filePath, { startOffset, duration: 2.0 }),
    getVolumeStats(filePath, { startOffset, duration: 5.0 }),
  ]);
  if (!first2 || !first5) return 'ambient';
  const gap = statsGlobal.mean - first2.mean;
  if (gap < 8) return 'hit';
  if (first5.mean - first2.mean > 4) return 'build';
  return 'ambient';
}

// Port de importer.py::detect_intro_outro (ffmpeg silencedetect) — utilisé par le bouton
// "Détecter automatiquement" des cue points, uniquement côté app locale (jamais exposé dans
// CuePointsEditor.vue web, décision actée Phase 4).
// Seuls comptent un silence qui DÉMARRE le fichier et un silence qui le TERMINE : une pause au
// milieu du titre était prise pour la fin de l'intro (et pour le début de l'outro).
function parseSilenceCue(output) {
  const EDGE_S = 0.1;
  const dm = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(output);
  const duration = dm ? +dm[1] * 3600 + +dm[2] * 60 + parseFloat(dm[3]) : 0;
  const silences = [];
  for (const m of output.matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
    if (m[1] === 'start') silences.push({ start: parseFloat(m[2]), end: null });
    else if (silences.length) silences[silences.length - 1].end = parseFloat(m[2]);
  }
  const first = silences[0];
  const last = silences[silences.length - 1];
  const round = v => Math.round(v * 10) / 10;
  const wholeFile = first && first.start <= EDGE_S && (first.end == null || first.end >= duration - EDGE_S);
  if (!duration || !silences.length || wholeFile) return { intro_seconds: 0, outro_seconds: 0 };
  return {
    intro_seconds: first.start <= EDGE_S ? round(first.end) : 0,
    outro_seconds: last.end == null || last.end >= duration - EDGE_S ? round(duration - last.start) : 0,
  };
}

function detectSilenceCue(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-i', filePath, '-af', 'silencedetect=noise=-50dB:d=0.5', '-f', 'null', NULL_OUTPUT]);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', () => resolve({ intro_seconds: 0, outro_seconds: 0 }));
    proc.on('close', () => {
      resolve(parseSilenceCue(stderr));
    });
  });
}

async function doRip(backendUrl, authToken, trackNumbers = null, trackOverrides = null) {
  // Avant tout await : deux POST /rip simultanés passaient sinon tous les deux le contrôle 409.
  ripState = initialRipState('detecting');
  discardPendingRip(); // sinon « réessayer l'envoi » pourrait renvoyer les pistes du CD précédent
  _cdStatusCache = { ts: 0, data: null };

  const rippedPaths = [];

  try {
    await quitMusicIfRunning();
    const disc = await getTocWithMb();
    if (!disc) throw new Error('Aucun disque audio détecté dans le lecteur');
    const { toc, mbData } = disc;

    // Filtrer les pistes si une sélection est fournie
    const tracksToRip = trackNumbers && trackNumbers.length > 0
      ? toc.tracks.filter(t => trackNumbers.includes(t.number))
      : toc.tracks;

    if (!tracksToRip.length) throw new Error('Aucune piste sélectionnée');
    ripState.totalTracks = tracksToRip.length;

    fs.mkdirSync(TMP_DIR, { recursive: true });

    ripState.status = 'ripping';
    const files = [];

    for (let i = 0; i < tracksToRip.length; i++) {
      ripState.currentTrack = i + 1;
      ripState.progress = Math.round((i / tracksToRip.length) * 60); // 0→60 %

      const tnum = tracksToRip[i].number;
      const fname = `track${String(tnum).padStart(2, '0')}.wav`;
      const fpath = path.join(TMP_DIR, fname);

      rippedPaths.push(fpath); // avant le rip : un fichier partiel doit aussi être nettoyé
      await ripTrack(tnum, fpath, toc);

      // Retrouver l'index original de la piste dans la TOC pour les métadonnées MB
      const origIdx = toc.tracks.findIndex(t => t.number === tnum);
      const tMeta = mbData?.tracks?.[origIdx >= 0 ? origIdx : i] || {};
      // Édition utilisateur (écran de sélection local-ui) prioritaire sur MusicBrainz ;
      // champ vidé volontairement → retombe sur MB puis sur le libellé générique.
      const edited = trackOverrides?.get(tnum);
      files.push({
        name: fname,
        filePath: fpath,
        meta: {
          title: edited?.title || tMeta.title || `Track ${tnum}`,
          artist: edited?.artist || tMeta.artist || mbData?.albumArtist || '',
          album: tMeta.album || mbData?.albumTitle || '',
          year: tMeta.year || mbData?.year || null,
          track_number: tnum,
          isrc: tMeta.isrc || null,
          mbid: tMeta.mbid || null,
        },
      });
    }

    // ---- Normalisation automatique -14 LUFS (optionnelle, réglage local à l'app) ----
    if (loadSettings().normalize_on_import_enabled) {
      ripState.status = 'normalizing';
      for (let i = 0; i < files.length; i++) {
        ripState.currentTrack = i + 1;
        ripState.progress = 60 + Math.round((i / files.length) * 10); // 60→70 %
        const normalizedLufs = await performAutoNormalize(files[i].filePath);
        if (normalizedLufs != null) files[i].meta.loudness_lufs = normalizedLufs;
      }
    }

    // ---- Pause : coupe physique locale optionnelle (Phase 2b) ----
    // La suite (upload) est déclenchée par POST /rip/confirm → finishRip(). rippedPaths
    // n'est volontairement PAS nettoyé ici (pas de `finally` sur ce try) : les fichiers
    // restent nécessaires jusqu'à la confirmation.
    ripState.progress = 90;
    ripState.status = 'trimming';
    ripState.pendingFiles = files.map(f => ({
      name: f.name,
      trackNumber: f.meta.track_number,
      title: f.meta.title,
      // Zones sans voix : jamais calculées au rip (analyse désormais toujours à la demande,
      // cf. /rip/analyze-vocal), donc toujours null ici tant que l'utilisateur n'a pas
      // cliqué « Analyser la voix » dans le mode « Jingle intérieur » de l'éditeur.
      vocalZones: f.meta.vocal_zones || null,
      // Mesure post-gain de la normalisation auto (si normalize_on_import_enabled) —
      // pré-remplit l'affichage "Mesuré" de l'outil Volume sans round-trip ni redécodage.
      loudnessLufs: f.meta.loudness_lufs ?? null,
    }));
    _pendingRip = { backendUrl, authToken, files, rippedPaths };
    return;

  } catch (e) {
    ripState.status = 'error';
    ripState.error = e.message;
    console.error('[doRip]', e.message);
    for (const fpath of rippedPaths) {
      try { fs.unlinkSync(fpath); } catch { /* ignore */ }
    }
  }
}

// Reprend après la pause 'trimming' (POST /rip/confirm) : upload vers le backend, coupé ou
// non selon les appels /trim reçus entretemps, puis nettoyage des fichiers temporaires locaux.
async function finishRip() {
  if (!_pendingRip) return;
  const { backendUrl, authToken, files } = _pendingRip;
  ripState.pendingFiles = undefined;
  ripState.error = null;
  ripState.canRetryUpload = false;

  try {
    ripState.progress = 90;
    ripState.status = 'uploading';

    const metaArr = files.map(f => f.meta);
    const upResult = await uploadToBackend(
      backendUrl, authToken,
      files.map(f => ({ name: f.name, filePath: f.filePath })),
      metaArr
    );

    ripState.fileIds = (upResult.files || []).map(f => f.file_id).filter(Boolean);
    ripState.filesMetadata = (upResult.files || []).map(f => f.metadata || {});
    ripState.progress = 100;
    ripState.status = 'done';
    // Nettoyage uniquement après succès confirmé — cf. catch ci-dessous : un rip peut
    // prendre plusieurs minutes, un simple accroc réseau lors de l'upload final ne doit
    // jamais forcer à tout re-riper le CD (bug réel constaté : EHOSTUNREACH transitoire
    // supprimait quand même les fichiers déjà rippés).
    discardPendingRip();
  } catch (e) {
    ripState.status = 'error';
    ripState.error = e.message;
    ripState.canRetryUpload = true;
    console.error('[finishRip]', e.message);
    // _pendingRip conservé volontairement : POST /rip/retry-upload relance l'upload avec
    // les mêmes fichiers déjà sur disque, sans repasser par le lecteur CD.
  }
}

// ============================================================
// Serveur HTTP
// ============================================================

const CORS_BASE_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// Le serveur écoute sur 127.0.0.1 mais un CORS wildcard laissait n'importe
// quelle page web ouverte dans le même navigateur déclencher /rip (avec son
// propre backend_url) et exfiltrer l'audio ripé — CSRF classique "serveur
// localhost". On restreint aux origines LAN/localhost, seul déploiement
// légitime du frontend RadioStation.
function isAllowedOrigin(origin) {
  if (!origin) return true; // appels non-navigateur (curl, diagnostics)
  // Déploiement avec domaine public configuré explicitement (hors LAN)
  if (process.env.RADIOSTATION_URL) {
    try { if (new URL(process.env.RADIOSTATION_URL).origin === origin) return true; } catch { /* ignore */ }
  }
  let hostname;
  try { hostname = new URL(origin).hostname; } catch { return false; }
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(hostname)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(hostname)) return true;
  const m172 = hostname.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (m172 && +m172[1] >= 16 && +m172[1] <= 31) return true;
  return false;
}

function buildCorsHeaders(origin) {
  return { ...CORS_BASE_HEADERS, 'Access-Control-Allow-Origin': origin || '*' };
}

function jsonResp(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...(res.corsHeaders || buildCorsHeaders(null)),
  });
  res.end(body);
}

const RIP_BUSY = ['detecting', 'ripping', 'normalizing', 'trimming', 'uploading'];

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// Toujours un objet : corps vide, JSON invalide, `null` ou tableau → {}
async function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw httpError(413, 'Requête trop volumineuse');
    chunks.push(c);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// Anti « DNS rebinding » : un site tiers dont le domaine pointe soudain sur 127.0.0.1 serait vu
// comme même origine par le navigateur ; son en-tête Host, lui, garde le nom du site.
function isLocalHost(host) {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host || '');
}

function sendFile(res, filePath, contentType, onClose) {
  const { size } = fs.statSync(filePath);
  res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': size, ...res.corsHeaders });
  // pipeline : ferme le fichier si le client coupe, et n'explose pas sur erreur de lecture
  pipeline(fs.createReadStream(filePath), res).catch(() => {}).finally(() => onClose?.());
}

async function handleRequest(req, res) {
  if (!isLocalHost(req.headers.host)) throw httpError(403, 'Hôte non autorisé');
  const origin = req.headers.origin;
  if (origin && !isAllowedOrigin(origin)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Origin non autorisée' }));
    return;
  }
  res.corsHeaders = buildCorsHeaders(origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, res.corsHeaders);
    res.end();
    return;
  }

  let url;
  try { url = new URL(`http://localhost${req.url}`); } catch { throw httpError(400, 'URL invalide'); }
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/status') {
    const cd = await checkCd();
    return jsonResp(res, 200, {
      ok: true, ...cd,
      platform: PLATFORM,
      bundledFfmpeg: BUNDLED_FFMPEG,
      version: APP_VERSION,
    });
  }

  if (req.method === 'GET' && pathname === '/update-check') {
    const force = url.searchParams.get('force') === 'true';
    const result = await checkForUpdates(force);
    return jsonResp(res, 200, {
      current_version: APP_VERSION,
      latest_version: result.latestVersion,
      update_available: !!(result.latestVersion && isVersionNewer(result.latestVersion, APP_VERSION)),
    });
  }

  if (req.method === 'GET' && pathname === '/rip/status') {
    return jsonResp(res, 200, { ...ripState });
  }

  if (req.method === 'GET' && pathname === '/toc') {
    try {
      if (RIP_BUSY.includes(ripState.status)) return jsonResp(res, 409, { error: 'Rip en cours' });
      await quitMusicIfRunning();
      const cached = await getTocWithMb();
      if (!cached) return jsonResp(res, 200, { tracks: [], discId: null, albumArtist: '', albumTitle: '', year: null });
      const { toc, mbData, discId } = cached;
      const tracks = toc.tracks.map((t, i) => {
        const mb = mbData?.tracks?.[i] || {};
        return {
          number: t.number,
          title: mb.title || `Track ${t.number}`,
          artist: mb.artist || mbData?.albumArtist || '',
          album: mb.album || mbData?.albumTitle || '',
          year: mb.year || mbData?.year || null,
          mbid: mb.mbid || null,
        };
      });
      return jsonResp(res, 200, {
        tracks,
        discId,
        albumArtist: mbData?.albumArtist || '',
        albumTitle: mbData?.albumTitle || '',
        year: mbData?.year || null,
        mbFound: !!mbData,
      });
    } catch (e) {
      return jsonResp(res, 500, { error: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/rip') {
    const payload = await readJsonBody(req);
    // Après lecture du corps : aucun await entre ce contrôle et le changement d'état de doRip
    if (RIP_BUSY.includes(ripState.status)) return jsonResp(res, 409, { error: 'Rip déjà en cours' });
    // Mode autonome (Phase 2c) : sans auth_token de session (pas de navigateur), retomber sur
    // le jeton d'appareil appairé stocké localement — même en-tête Authorization: Bearer côté
    // backend, qui distingue les deux via get_current_user_or_device_token. Le backend garde
    // toujours la priorité quand un navigateur pilote la requête (comportement inchangé).
    const stored = loadSettings();
    const backendUrl = payload.backend_url || stored.server_url || process.env.RADIOSTATION_URL || 'http://localhost:8000';
    const authToken = payload.auth_token || stored.device_token || '';
    const trackNumbers = Array.isArray(payload.track_numbers) && payload.track_numbers.length > 0
      ? payload.track_numbers.map(Number).filter(n => n > 0)
      : null;
    // Titres/artistes édités par l'utilisateur sur l'écran de sélection (local-ui) —
    // prioritaires sur MusicBrainz. Optionnel : le flux web n'envoie que track_numbers.
    const trackOverrides = new Map();
    if (Array.isArray(payload.tracks)) {
      for (const t of payload.tracks) {
        const num = Number(t?.number);
        if (num > 0) {
          trackOverrides.set(num, {
            title: typeof t.title === 'string' ? t.title.trim() : '',
            artist: typeof t.artist === 'string' ? t.artist.trim() : '',
          });
        }
      }
    }
    doRip(backendUrl, authToken, trackNumbers, trackOverrides).catch(e => console.error('[rip]', e));
    jsonResp(res, 200, { status: 'started' });
    return;
  }

  // ── Coupe physique locale d'une piste rippée (Phase 2b) ──────────────────────
  // Une seule fois par piste : start_ms/end_ms sont des positions absolues dans le
  // fichier rippé ORIGINAL, pas relatives à un appel /trim précédent sur la même piste.
  if (req.method === 'POST' && pathname === '/trim') {
    if (ripState.status !== 'trimming' || !_pendingRip) {
      return jsonResp(res, 409, { error: 'Aucune piste en attente de coupe' });
    }
    const payload = await readJsonBody(req);
    const trackNumber = Number(payload.track_number);
    const startMs = Number(payload.start_ms) || 0;
    const endMs = payload.end_ms != null ? Number(payload.end_ms) : null;
    const file = _pendingRip?.files.find(f => f.meta.track_number === trackNumber);
    if (!file) return jsonResp(res, 404, { error: 'Piste inconnue' });
    try {
      // Montage/volume/fondus (éditeur unifié v1.7) → une passe filter_complex ;
      // simple coupe tête/queue → chemin historique trimWavFile (plus léger).
      if (editNeedsFullPass(payload)) {
        await applyAudioEdit(file.filePath, payload);
      } else {
        await trimWavFile(file.filePath, startMs, endMs);
      }
      // Le fichier vient d'être réécrit : les zones vocales détectées au rip sont
      // exprimées dans l'ancienne timeline — on les retire pour que l'auto-sélection
      // backend ne place pas la zone jingle au mauvais endroit (l'UI envoie de toute
      // façon la zone explicite remappée via /import, cf. overlay_zone_* côté backend).
      delete file.meta.vocal_zones;
      const durationSeconds = await probeLocalDurationSeconds(file.filePath);
      jsonResp(res, 200, { status: 'trimmed', track_number: trackNumber, duration_seconds: durationSeconds });
    } catch (e) {
      jsonResp(res, 500, { error: e.message });
    }
    return;
  }

  // ── Analyse vocale à la demande pendant 'trimming' (mode « Jingle intérieur ») ──
  // Toujours déclenchée par l'utilisateur (bouton « Analyser la voix » de l'éditeur),
  // jamais automatiquement au rip.
  if (req.method === 'POST' && pathname === '/rip/analyze-vocal') {
    if (ripState.status !== 'trimming' || !_pendingRip) {
      return jsonResp(res, 409, { error: 'Aucune piste en attente de coupe' });
    }
    const payload = await readJsonBody(req);
    const file = _pendingRip?.files.find(f => f.meta.track_number === Number(payload.track_number));
    if (!file) return jsonResp(res, 404, { error: 'Piste inconnue' });
    if (!file.meta.vocal_zones && !file._vocalAnalyzed) {
      const zones = await analyzeVocalZones(file.filePath, null);
      file._vocalAnalyzed = true;
      if (zones.length > 0) file.meta.vocal_zones = zones;
    }
    jsonResp(res, 200, { track_number: file.meta.track_number, zones: file.meta.vocal_zones || [] });
    return;
  }

  // ── Confirmation : reprend le rip en pause (upload) après coupe éventuelle ───
  if (req.method === 'POST' && pathname === '/rip/confirm') {
    if (ripState.status !== 'trimming' || !_pendingRip) {
      return jsonResp(res, 409, { error: 'Aucun rip en attente de confirmation' });
    }
    finishRip().catch(e => console.error('[rip/confirm]', e));
    jsonResp(res, 200, { status: 'confirmed' });
    return;
  }

  // ── Retour à zéro : CD terminé, erreur ou abandon pendant l'édition. Sans cette route, l'état
  // 'done'/'error' restait figé et l'interface y revenait sans fin (jusqu'au redémarrage).
  if (req.method === 'POST' && pathname === '/rip/reset') {
    if (RIP_BUSY.includes(ripState.status) && ripState.status !== 'trimming') {
      return jsonResp(res, 409, { error: 'Rip en cours' });
    }
    discardPendingRip();
    ripState = initialRipState();
    _cdStatusCache = { ts: 0, data: null };
    return jsonResp(res, 200, { status: 'idle' });
  }

  // ── Réessai de l'upload final après échec réseau (ex. EHOSTUNREACH) — les fichiers
  // rippés restent sur disque (cf. finishRip, _pendingRip non vidé sur erreur), pas besoin
  // de relancer le rip CD depuis le début.
  if (req.method === 'POST' && pathname === '/rip/retry-upload') {
    if (ripState.status !== 'error' || !_pendingRip) {
      return jsonResp(res, 409, { error: 'Aucun envoi en échec à réessayer' });
    }
    finishRip().catch(e => console.error('[rip/retry-upload]', e));
    jsonResp(res, 200, { status: 'retrying' });
    return;
  }

  // ══ Import de fichiers locaux hors CD (Phase 4) ═══════════════════════════════
  // Pas de machine à états serveur ici (contrairement au rip CD, pas de lecture disque
  // longue) : chaque appel ffmpeg est attendu et répond directement — la webview pilote
  // la séquence (upload → convert? → trim? → detect-cue?/analyze-loudness? → /import).

  if (req.method === 'POST' && pathname === '/files/upload') {
    try {
      const raw = await readRawBody(req);
      const parts = parseMultipart(raw, req.headers['content-type']);
      const filePart = parts.find(p => p.name === 'file' && p.filename);
      if (!filePart) return jsonResp(res, 400, { error: 'Aucun fichier reçu (champ "file" attendu)' });
      const ext = path.extname(filePart.filename) || '.dat';
      const id = crypto.randomBytes(8).toString('hex');
      const dir = path.join(TMP_DIR, 'files', id);
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, `original${ext}`);
      fs.writeFileSync(filePath, filePart.data);
      // Normalisation automatique -14 LUFS (réglage local à l'app) — avant sonde de durée,
      // même ordre que le rip CD ; /files/convert partira ensuite d'un fichier déjà normalisé.
      let loudnessLufs = null;
      if (loadSettings().normalize_on_import_enabled) {
        loudnessLufs = await performAutoNormalize(filePath);
      }
      const durationSeconds = await probeLocalDurationSeconds(filePath);
      const guessed = parseFilenameTitleArtist(filePart.filename);
      _localFiles.set(id, { dir, filePath, ext, originalName: filePart.filename, convertedPath: null });
      return jsonResp(res, 200, {
        file_id: id,
        name: filePart.filename,
        duration_seconds: durationSeconds,
        title: guessed.title,
        artist: guessed.artist,
        // Mesure réelle du fichier tel qu'il est stocké après normalisation auto (gain
        // appliqué OU skippé si déjà proche de la cible) — null seulement si désactivée ou
        // échec de mesure. Pré-remplit l'affichage "Mesuré" côté client.
        loudness_lufs: loudnessLufs,
      });
    } catch (e) {
      return jsonResp(res, 500, { error: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/files/convert') {
    const payload = await readJsonBody(req);
    const entry = _localFiles.get(payload.file_id);
    if (!entry) return jsonResp(res, 404, { error: 'Fichier inconnu' });
    const format = payload.format || 'original';
    if (!['original', 'flac', 'aac'].includes(format)) {
      return jsonResp(res, 400, { error: 'Format invalide. Valeurs: original, flac, aac' });
    }
    if (format === 'original') {
      entry.convertedPath = null;
      return jsonResp(res, 200, { status: 'done', file_id: payload.file_id, format });
    }
    const outExt = format === 'flac' ? '.flac' : '.m4a';
    const outPath = path.join(entry.dir, `converted${outExt}`);
    const args = format === 'flac'
      ? ['-y', '-i', entry.filePath, '-c:a', 'flac', outPath]
      : ['-y', '-i', entry.filePath, '-c:a', 'aac', '-b:a', '256k', outPath];
    try {
      await runFfmpeg(args);
      entry.convertedPath = outPath;
      jsonResp(res, 200, { status: 'done', file_id: payload.file_id, format });
    } catch (e) {
      jsonResp(res, 500, { error: e.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/files/trim') {
    const payload = await readJsonBody(req);
    const entry = _localFiles.get(payload.file_id);
    if (!entry) return jsonResp(res, 404, { error: 'Fichier inconnu' });
    const startMs = Number(payload.start_ms) || 0;
    const endMs = payload.end_ms != null ? Number(payload.end_ms) : null;
    const targetPath = entry.convertedPath || entry.filePath;
    try {
      // Même aiguillage que /trim (CD) : montage/volume/fondus → filter_complex.
      if (editNeedsFullPass(payload)) {
        await applyAudioEdit(targetPath, payload);
      } else {
        await trimWavFile(targetPath, startMs, endMs);
      }
      entry.vocalZones = undefined; // timeline modifiée → zones vocales caduques
      const durationSeconds = await probeLocalDurationSeconds(targetPath);
      jsonResp(res, 200, { status: 'trimmed', file_id: payload.file_id, duration_seconds: durationSeconds });
    } catch (e) {
      jsonResp(res, 500, { error: e.message });
    }
    return;
  }

  // ── Analyse vocale d'un fichier local (mode « Jingle intérieur » de l'éditeur) ──
  // Toujours à la demande, sur clic du bouton « Analyser la voix » (jamais automatique).
  if (req.method === 'POST' && pathname === '/files/analyze-vocal') {
    const payload = await readJsonBody(req);
    const entry = _localFiles.get(payload.file_id);
    if (!entry) return jsonResp(res, 404, { error: 'Fichier inconnu' });
    if (entry.vocalZones === undefined) {
      const targetPath = entry.convertedPath || entry.filePath;
      const durationSeconds = await probeLocalDurationSeconds(targetPath);
      entry.vocalZones = await analyzeVocalZones(targetPath, durationSeconds ? durationSeconds * 1000 : null);
    }
    jsonResp(res, 200, { file_id: payload.file_id, zones: entry.vocalZones || [] });
    return;
  }

  if (req.method === 'POST' && pathname === '/files/detect-cue') {
    const payload = await readJsonBody(req);
    const entry = _localFiles.get(payload.file_id);
    if (!entry) return jsonResp(res, 404, { error: 'Fichier inconnu' });
    const targetPath = entry.convertedPath || entry.filePath;
    const cue = await detectSilenceCue(targetPath);
    jsonResp(res, 200, { file_id: payload.file_id, ...cue });
    return;
  }

  if (req.method === 'POST' && pathname === '/files/analyze-loudness') {
    const payload = await readJsonBody(req);
    const entry = _localFiles.get(payload.file_id);
    if (!entry) return jsonResp(res, 404, { error: 'Fichier inconnu' });
    const targetPath = entry.convertedPath || entry.filePath;
    const cueInSeconds = Number(payload.cue_in_seconds) || 0;
    try {
      const [loudnessLufs, statsGlobal, endType, startType] = await Promise.all([
        detectLoudnessLufs(targetPath),
        getVolumeStats(targetPath),
        detectEndType(targetPath),
        detectStartType(targetPath, cueInSeconds),
      ]);
      jsonResp(res, 200, {
        file_id: payload.file_id,
        loudness_lufs: loudnessLufs,
        energy: detectEnergyFromMean(statsGlobal?.mean),
        end_type: endType,
        start_type: startType,
      });
    } catch (e) {
      jsonResp(res, 500, { error: e.message });
    }
    return;
  }

  // Upload groupé vers le backend distant (originaux ou convertis/coupés) — même mécanisme
  // que finishRip() côté CD (uploadToBackend), déclenché une fois que l'utilisateur a validé
  // la coupe/cue de tous les fichiers sélectionnés. Les file_id retournés sont ensuite
  // consommés un par un via /import (proxy déjà générique, inchangé par Phase 4).
  if (req.method === 'POST' && pathname === '/files/finish') {
    const payload = await readJsonBody(req);
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) return jsonResp(res, 400, { error: 'Aucun fichier à envoyer' });

    const stored = loadSettings();
    const backendUrl = stored.server_url || process.env.RADIOSTATION_URL || 'http://localhost:8000';
    const authToken = stored.device_token || '';

    const files = [];
    const metaArr = [];
    const sentItemIdx = []; // index (dans items) de chaque fichier réellement envoyé
    for (const [idx, it] of items.entries()) {
      const entry = _localFiles.get(it.file_id);
      if (!entry) continue; // ex. serveur redémarré entre l'upload local et l'envoi
      const targetPath = entry.convertedPath || entry.filePath;
      const ext = path.extname(targetPath);
      const safeName = (it.title || entry.originalName || 'track').replace(/[/\\:*?"<>|\x00-\x1f]/g, '_');
      files.push({ name: `${safeName}${ext}`, filePath: targetPath });
      metaArr.push({ title: it.title, artist: it.artist, album: it.album, year: it.year });
      sentItemIdx.push(idx);
    }
    if (!files.length) return jsonResp(res, 400, { error: 'Fichiers introuvables (session expirée ?)' });

    try {
      const upResult = await uploadToBackend(backendUrl, authToken, files, metaArr);
      // Réponse ALIGNÉE sur items (null aux positions skippées) : le client mappe
      // file_ids[i] → items[i] par index — un item inconnu silencieusement omis
      // décalerait tous les suivants (mauvais backendFileId → mauvais titre/cue au
      // /import suivant). Bug réel trouvé par test le 16 juil 2026.
      const upFiles = upResult.files || [];
      const fileIds = new Array(items.length).fill(null);
      const filesMetadata = new Array(items.length).fill(null);
      sentItemIdx.forEach((itemIdx, k) => {
        fileIds[itemIdx] = upFiles[k]?.file_id || null;
        filesMetadata[itemIdx] = upFiles[k]?.metadata || {};
      });
      jsonResp(res, 200, { file_ids: fileIds, files_metadata: filesMetadata });
      // Nettoyage seulement après succès confirmé : un accroc réseau lors de l'upload ne
      // doit pas supprimer les fichiers déjà convertis/coupés — même bug que finishRip()
      // (CD) évité ici. Sur erreur, _localFiles reste utilisable pour un nouvel essai via
      // un second POST /files/finish avec les mêmes file_id (aucun endpoint dédié : le
      // frontend renvoie simplement la même requête).
      for (const it of items) {
        const entry = _localFiles.get(it.file_id);
        if (entry) {
          try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch { /* ignore */ }
          _localFiles.delete(it.file_id);
        }
      }
    } catch (e) {
      jsonResp(res, 502, { error: e.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/files/preview/')) {
    const id = pathname.slice('/files/preview/'.length);
    const entry = _localFiles.get(id);
    const targetPath = entry && (entry.convertedPath || entry.filePath);
    if (!entry || !fs.existsSync(targetPath)) {
      return jsonResp(res, 404, { error: 'Fichier indisponible' });
    }
    const audioMime = {
      '.wav': 'audio/wav', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
      '.aac': 'audio/aac', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
    }[path.extname(targetPath).toLowerCase()] || 'application/octet-stream';
    return sendFile(res, targetPath, audioMime);
  }

  // ── Préecoute d'une piste déjà rippée (statut 'trimming', avant upload) ──────
  // Distinct de /preview/:n (préecoute avant rip, relit directement le CD) : ici on sert
  // le fichier local déjà rippé/coupé, sans re-lecture disque, sans le supprimer après envoi
  // (il doit rester disponible tant que l'utilisateur ajuste la coupe ou revoit l'aperçu).
  if (req.method === 'GET' && pathname.startsWith('/rip-preview/')) {
    const trackNumber = parseInt(pathname.slice('/rip-preview/'.length), 10);
    const file = _pendingRip?.files.find(f => f.meta.track_number === trackNumber);
    if (!file || !fs.existsSync(file.filePath)) {
      return jsonResp(res, 404, { error: 'Piste indisponible' });
    }
    return sendFile(res, file.filePath, 'audio/wav');
  }

  if (req.method === 'GET' && pathname === '/diagnostics') {
    const run = cmd => new Promise(resolve => {
      exec(cmd, { timeout: 10000 }, (_e, out) => resolve(out || ''));
    });
    const [statusOut, tocOut] = await Promise.all([
      run('drutil status 2>&1'),
      run('drutil toc 2>&1'),
    ]);
    return jsonResp(res, 200, {
      platform: PLATFORM,
      bundledFfmpeg: BUNDLED_FFMPEG,
      drutil_status: statusOut,
      drutil_toc: tocOut,
      macos_cd_volume: findMacosCdVolume(),
      macos_cd_device: PLATFORM === 'darwin' ? getMacosCdDevice() : null,
    });
  }

  // ── Préecoute d'une piste ─────────────────────────────────────────────────
  if (req.method === 'GET' && pathname.startsWith('/preview/')) {
    const trackNum = parseInt(pathname.slice('/preview/'.length), 10);
    if (!trackNum || trackNum < 1 || trackNum > 99) {
      return jsonResp(res, 400, { error: 'Numéro de piste invalide' });
    }

    if (RIP_BUSY.includes(ripState.status)) return jsonResp(res, 409, { error: 'Lecteur occupé par le rip' });

    // Même lecteur que le rip, sur les 3 OS (cdda:// n'a jamais fonctionné avec ffmpeg)
    const tmpPath = path.join(os.tmpdir(), `rspreview-${trackNum}-${crypto.randomBytes(6).toString('hex')}.wav`);
    const cleanup = () => { try { fs.unlinkSync(tmpPath); } catch { /* jamais créé */ } };
    try {
      await ripTrack(trackNum, tmpPath, _tocCache?.toc);
    } catch (e) {
      cleanup();
      return jsonResp(res, 503, { error: e.message });
    }
    return sendFile(res, tmpPath, 'audio/wav', cleanup);
  }

  // ── Paramètres ──────────────────────────────────────────────────────────────
  if (req.method === 'GET' && pathname === '/settings') {
    return jsonResp(res, 200, loadSettings());
  }

  if (req.method === 'POST' && pathname === '/settings') {
    const payload = await readJsonBody(req);
    // Les trays natifs (Swift/C#/Python) spawnent ce serveur en process séparé — cet endpoint
    // HTTP est leur seul moyen d'écrire dans settings.json, y compris pour stocker
    // server_url/device_token après un appairage (Phase 2c) — pas seulement vocal_analysis_level.
    const updates = {};
    if (payload.vocal_analysis_level !== undefined && ['fast', 'precise', 'precise_eco'].includes(payload.vocal_analysis_level)) updates.vocal_analysis_level = payload.vocal_analysis_level;
    if (payload.fast_rip_enabled !== undefined) updates.fast_rip_enabled = !!payload.fast_rip_enabled;
    if (payload.normalize_on_import_enabled !== undefined) updates.normalize_on_import_enabled = !!payload.normalize_on_import_enabled;
    if (payload.server_url !== undefined) updates.server_url = String(payload.server_url);
    if (payload.device_token !== undefined) updates.device_token = String(payload.device_token);
    const s = saveSettings(updates);
    jsonResp(res, 200, s);
    return;
  }

  // ── Finalisation d'un import (page locale, Phase 2b « interface embarquée ») ─
  // Proxy serveur-à-serveur vers le vrai backend — cf. proxyImportToBackend (évite CORS).
  // Titre musical (comportement historique, chemin backend par défaut).
  if (req.method === 'POST' && pathname === '/import') {
    const settings = loadSettings();
    if (!settings.server_url || !settings.device_token) {
      return jsonResp(res, 401, { error: "Application non appairée — connectez-la d'abord depuis le site." });
    }
    const payload = await readJsonBody(req);
    try {
      const result = await proxyImportToBackend(settings.server_url, settings.device_token, payload);
      jsonResp(res, 200, result);
    } catch (e) {
      jsonResp(res, 502, { error: e.message });
    }
    return;
  }

  // ── Jingle/spot/promo (Phase « import multi-type ») — même proxy que /import, chemin
  // backend différent selon le type choisi dans local-ui (sélecteur du flux "fichiers
  // locaux" uniquement, pas le flux CD qui reste titre musical exclusivement).
  const MULTI_TYPE_IMPORT_ROUTES = {
    '/import-jingle': '/api/importer/import-jingle',
    '/import-spot': '/api/importer/import-spot',
    '/import-promo': '/api/importer/import-promo',
  };
  if (req.method === 'POST' && MULTI_TYPE_IMPORT_ROUTES[pathname]) {
    const settings = loadSettings();
    if (!settings.server_url || !settings.device_token) {
      return jsonResp(res, 401, { error: "Application non appairée — connectez-la d'abord depuis le site." });
    }
    const payload = await readJsonBody(req);
    try {
      const result = await proxyImportToBackend(
        settings.server_url, settings.device_token, payload, MULTI_TYPE_IMPORT_ROUTES[pathname],
      );
      jsonResp(res, 200, result);
    } catch (e) {
      jsonResp(res, 502, { error: e.message });
    }
    return;
  }

  // ── Listes campagnes/catégories (pour les selects destination spot/promo) — proxy GET,
  // allowlist explicite de 3 chemins backend, pas de proxy générique (cf. proxyGetFromBackend).
  const CAMPAIGN_LIST_ROUTES = {
    '/campaigns/ads': '/api/ads/campaigns',
    '/campaigns/promos': '/api/promos/campaigns',
    '/categories/ads': '/api/ads/categories',
  };
  if (req.method === 'GET' && CAMPAIGN_LIST_ROUTES[pathname]) {
    const settings = loadSettings();
    if (!settings.server_url || !settings.device_token) {
      return jsonResp(res, 401, { error: "Application non appairée — connectez-la d'abord depuis le site." });
    }
    try {
      const result = await proxyGetFromBackend(settings.server_url, settings.device_token, CAMPAIGN_LIST_ROUTES[pathname]);
      jsonResp(res, 200, result);
    } catch (e) {
      jsonResp(res, 502, { error: e.message });
    }
    return;
  }

  // ── Page locale d'import (Phase 2b « interface embarquée ») — servie directement par ce
  // serveur : la webview système pointe ici (127.0.0.1:19847) plutôt que sur le site distant,
  // pour un import qui ne dépend d'aucune page servie par le Pi (seul l'envoi final y va).
  if (req.method === 'GET' && (pathname === '/' || pathname.startsWith('/local-ui/'))) {
    const relPath = pathname === '/' ? 'index.html' : pathname.slice('/local-ui/'.length);
    const baseDir = path.join(__dirname, 'local-ui');
    const filePath = path.normalize(path.join(baseDir, relPath));
    const isInsideBase = filePath === baseDir || filePath.startsWith(baseDir + path.sep);
    if (!isInsideBase || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      return jsonResp(res, 404, { error: 'Fichier introuvable' });
    }
    const ext = path.extname(filePath);
    const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
    return sendFile(res, filePath, mime);
  }

  jsonResp(res, 404, { error: 'Not found' });
}

// Filet unique : une exception dans une route (URL invalide, binaire non exécutable…) devenait
// une promesse rejetée non gérée, ce qui arrête Node — donc toute l'application.
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(e => {
    if (!e.statusCode) console.error(`[http] ${req.method} ${req.url} :`, e);
    if (res.headersSent) return res.destroy();
    jsonResp(res, e.statusCode || 500, { error: e.message });
  });
});

// ============================================================
// Démarrage
// ============================================================

server.on('error', e => {
  console.error(e.code === 'EADDRINUSE'
    ? `Port ${PORT} déjà utilisé : Import Studio est sans doute déjà lancé.`
    : `Serveur : ${e.message}`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  // Fichiers d'une session précédente abandonnée (jusqu'à ~700 Mo par CD). Seulement une fois
  // le port obtenu : une seconde instance ne doit pas vider ceux de la première.
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  console.log(`RadioStation Import Studio v${APP_VERSION} — http://127.0.0.1:${PORT}`);
  console.log(`Plateforme : ${PLATFORM} | ffmpeg bundlé : ${BUNDLED_FFMPEG}`);
  if (PLATFORM === 'win32') console.log(`Lecteur CD : ${getCdDevice()}`);
});
