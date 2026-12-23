#!/bin/bash
cd "$(dirname "$0")"

if ! command -v node &>/dev/null; then
    osascript -e 'display alert "Node.js manquant" message "Installez Node.js depuis https://nodejs.org ou via : brew install node"'
    exit 1
fi

[ -d node_modules ] || npm ci --omit=dev || exit 1

echo "RadioStation Import Studio — démarrage..."
node main.js
