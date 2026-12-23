#!/bin/bash
# Lance toute la suite de tests d'Import Studio (en parallèle : ports et dossiers distincts).
# Prérequis : node >= 22, ffmpeg (fixtures), et pour les tests d'interface un module playwright
# accessible (NODE_PATH=... ou PLAYWRIGHT_MODULE=/chemin/vers/playwright).
# REQUIRE_UI=1 : échoue si playwright manque, au lieu de sauter ces tests (CI).
set -e
cd "$(dirname "$0")"
./generate-fixtures.sh
SUITES="unit-tests http-tests vocal-analysis-tests"
if node -e "require(process.env.PLAYWRIGHT_MODULE || 'playwright')" 2>/dev/null; then
  SUITES="$SUITES ui-tests zoom-tests normalize-auto-check cd-flow-tests"
elif [ -n "$REQUIRE_UI" ]; then
  echo "playwright introuvable"; exit 1
else
  echo "(tests d'interface sautés : playwright introuvable — NODE_PATH ou PLAYWRIGHT_MODULE requis)"
fi
mkdir -p .tmp/logs
PIDS=()
for s in $SUITES; do node "$s.js" > ".tmp/logs/$s.log" 2>&1 & PIDS+=($!); done
FAILED=0; i=0
for s in $SUITES; do
  if wait "${PIDS[$i]}"; then echo "OK     $s — $(grep -E ' ok, ' ".tmp/logs/$s.log" | tail -1)"
  else FAILED=1; echo "ÉCHEC  $s"; grep -vE '^  ok' ".tmp/logs/$s.log" | tail -30; fi
  i=$((i+1))
done
[ $FAILED = 0 ] && echo "SUITE COMPLÈTE OK"
exit $FAILED
