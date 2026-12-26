# CLAUDE.md

Ce fichier guide Claude Code (claude.ai/code) pour ce dépôt. Répondre en français.

**Duffas Import** (ex-« CD Ripper » puis « RadioStation Import Studio », renommé le 26/12/2026) : application de bureau qui
importe des CD audio ou des fichiers locaux vers un serveur RadioStation, avec montage, volume,
fondus, cue points et zone de jingle. Le dossier local garde l'ancien nom ; le dépôt GitHub
s'appelle désormais `jduffas/radiostation-import-studio` (l'ancienne URL redirige).

**Toujours `git fetch` avant de commencer** : le développement se fait aussi depuis une autre
machine, et cette copie a déjà eu 96 commits de retard.

## Architecture

- **`main.js`** : serveur Node partagé par les 3 OS, sur `127.0.0.1:19847`, lancé comme process
  séparé par la coquille. Lecture CD, ffmpeg, envoi vers RadioStation (`backendRequest`).
- **`local-ui/`** : interface (JS sans framework ni étape de build), servie par `main.js`.
- **`vocal-precise.js`** : analyse vocale « précise » optionnelle (ONNX, modèle de 64 Mo
  téléchargé au premier usage) ; `models/bd.rnnn` sert à l'analyse rapide.
- **Coquilles natives** (icône système, fenêtre webview, appairage
  `radiostation-importstudio://pair?server=…&code=…`) : `swift-tray/App.swift` (macOS),
  `csharp-tray/` (Windows, .NET 10), `python-tray/main.py` (Linux).

Réglages : `~/.radiostation-import-studio/settings.json` (contient le jeton d'appareil, droits
0600) ; l'ancien `~/.radiostation-cd-ripper/` n'est lu qu'en repli. Journal macOS :
`~/Library/Caches/fr.radiostation.import-studio/server.log`.

### Lecture des CD

| OS | Méthode |
|---|---|
| macOS | volume monté + `afconvert`, sinon `dd` ; table des matières par `drutil` |
| Windows | `RadioStationImportStudio.exe --cd-toc / --cd-rip` (`CdReaderWin.cs`) |
| Linux | `cdparanoia`, à installer sur le système |

### Pièges connus

- ffmpeg-static ne sait pas lire `cdda://`, sur aucun OS.
- Ne pas réintroduire `ffprobe-static` : son binaire « darwin/arm64 » est en réalité x86_64. La
  durée vient de `probeAudio()` (ffmpeg).
- Le ffmpeg livré est en version 6.0 : ses sorties diffèrent parfois du ffmpeg système (deux
  résumés `ebur128`). Tester avec le binaire de `node_modules/ffmpeg-static`.
- **Ne jamais normaliser** : l'app mesure (`measureLoudness()`) et envoie `loudness_lufs` +
  `true_peak_dbtp` ; RadioStation applique le gain à la diffusion (`docs/PLAN-GAIN-PAR-TITRE.md`
  du serveur). Un fichier modifié dans l'éditeur est remesuré avant l'envoi.
- **Un titre par requête** vers `/api/importer/upload-with-metadata` (`uploadToBackend`) : Cloudflare refuse plus de
  100 Mo d'un coup. Un nouvel essai ne renvoie que les titres manquants, après avoir vérifié que la station n'a pas
  oublié les autres (elle les garde en mémoire). Ne jamais effacer un fichier avant que tout soit reçu.
- WKWebView n'affiche ni `alert()` ni sélecteur de fichiers sans méthode dédiée du
  `WKUIDelegate`. Dans l'interface, utiliser `notify()`.
- État du rip : `idle → detecting → ripping → measuring → trimming → uploading → done | error` ;
  seul `POST /rip/reset` ramène à `idle`.

## Tests

```bash
npm test    # toute la suite ; résultats détaillés dans tests/.tmp/logs/
```

Les tests d'interface demandent Playwright, volontairement absent de `package.json` (il serait
embarqué dans l'app) : l'installer ailleurs et définir
`PLAYWRIGHT_MODULE=/chemin/node_modules/playwright`, sinon ils sont sautés. `cd-flow-tests.js`
joue le parcours CD complet avec un faux `cdparanoia` : aucun lecteur requis. La CI
(`tests.yml`) lance tout sur Ubuntu et macOS.

Non couvert : lecture d'un vrai CD, coquilles natives, `CdReaderWin.cs`.

## Nom

« Duffas Import » partout où l'utilisateur le voit. Gardés exprès (techniques) : dépôt, noms des fichiers publiés
(`RadioStation-Import-Studio.*`, lus par les stations déjà installées), identifiant du bundle, schéma d'URL, exécutable et
dossier d'installation Windows. Sur macOS l'app s'appelle désormais `Duffas Import.app` : l'ancienne reste dans
Applications, le dire dans les notes de version.

## Build et publication

```bash
./scripts/build-mac-native.sh arm64   # ou x64 → dist-native/RadioStation-Import-Studio.dmg
```

Compile la coquille, télécharge Node 24, embarque ffmpeg et vérifie l'architecture de chaque
binaire. macOS 13.5 minimum (exigence de Node 24). Signature et notarisation seulement si
`APPLE_CERT_AVAILABLE=true` avec `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`.

- `build-native-test.yml` (manuel, ou en poussant une branche `build-test/*`) : construit les 3 OS
  sans publier. À faire avant chaque tag.
- `release.yml` : pousser un tag `vX.Y.Z` construit et **publie** la release pour tous les
  utilisateurs. La version vient de `package.json`.
