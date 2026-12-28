#!/usr/bin/env bash
# Walks the installed release build on the emulator or simulator that is up:
# the sign-in screens, then Advanced protection turned on and off
# (apps/mobile/maestro/flows). Only real screens: a release build has no test
# link. The other flows need the e2e build.
#
#   bash .github/scripts/walk.sh <server as the app reaches it>
set -euo pipefail

server=${1:?usage: walk.sh <server>}
out=$PWD/smoke/walk
mkdir -p "$out"
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
export MAESTRO_DRIVER_STARTUP_TIMEOUT=180000

# The flows find buttons by the words of the catalogs.
node apps/mobile/maestro/words.mjs
for flow in sign-in protection; do
  "${RUNNER_TEMP:?}/maestro/bin/maestro" test -e "SERVER=$server" \
    --debug-output "$out/$flow" --flatten-debug-output \
    "apps/mobile/maestro/flows/$flow.yaml"
done
