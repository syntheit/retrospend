#!/usr/bin/env bash
# Puts the Maestro CLI, which drives the app on an emulator or a simulator, into
# $RUNNER_TEMP/maestro. The version is the one flake.nix brings, and its checksum
# the one nixpkgs holds for it. Needs Java 17 or newer.
set -euo pipefail

version=2.11.0
sha256=5384593cb4e7a106489e75a821d157dd43f4e438df6bc308b72e82c685e1283a

cd "${RUNNER_TEMP:?}"
curl -fsSL --retry 5 --retry-all-errors -o maestro.zip \
  "https://github.com/mobile-dev-inc/maestro/releases/download/cli-$version/maestro.zip"
echo "$sha256  maestro.zip" | shasum -a 256 -c -
unzip -q maestro.zip
rm maestro.zip
maestro/bin/maestro --version
