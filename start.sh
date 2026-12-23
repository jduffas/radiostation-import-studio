#!/bin/bash
cd "$(dirname "$0")"

if ! command -v node &>/dev/null; then
    echo "Node.js manquant. Installez-le : sudo apt install nodejs"
    exit 1
fi

[ -d node_modules ] || npm ci --omit=dev || exit 1

echo "RadioStation Import Studio — démarrage..."
node main.js
