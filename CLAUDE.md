# CLAUDE.md

Ce fichier guide Claude Code (claude.ai/code) pour ce dépôt.

## Stack

Coquille native par OS (Electron a été retiré, v1.3.0) :

- **macOS** : `swift-tray/App.swift` — app AppKit menu bar (`.accessory`, pas d'icône
  Dock), utilise `NSStatusItem` pour le menu et `UNUserNotificationCenter` pour les
  notifications. Gère aussi l'appairage autonome via le schéma d'URL
  `radiostation-cdripper://pair?server=…&code=…` (Apple Event `kAEGetURL`).
- **Windows / Linux** : coquilles équivalentes dans `csharp-tray/` et `python-tray/`.
- **`main.js`** : serveur Node.js partagé par les 3 OS, spawné comme process séparé
  (pas de `require()` direct) par chaque coquille, écoute sur `127.0.0.1:19847`.
  Expose `/status` et `/settings` (GET/POST, ex. `vocal_analysis_enabled`,
  `server_url`, `device_token`).

Les réglages persistés côté client vivent dans `~/.radiostation-cd-ripper/settings.json`.

## Build macOS

```bash
./scripts/build-mac-native.sh arm64   # Apple Silicon
./scripts/build-mac-native.sh x64     # Intel
```

Le script compile `App.swift` avec `swiftc`, télécharge un Node.js autonome, embarque
`main.js` + `node_modules` (prod uniquement) dans `Contents/Resources`, extrait les
binaires `ffmpeg`/`ffprobe` avec des shims légers, puis génère le DMG.

Binaire produit : `dist-native/RadioStation-CD-Ripper.dmg` (app : `dist-native/RadioStation CD Ripper.app`).

La signature codesign et la notarisation ne s'activent que si `APPLE_CERT_AVAILABLE=true`
et les identifiants Apple (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`)
sont fournis — un build local sans compte développeur les ignore simplement.
