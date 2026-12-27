#!/usr/bin/env bash
# Fails when R8 removed the constructor of a class that WorkManager or Room
# creates by reflection. Such a build starts and looks fine, but its background
# checks never run, so no notification ever comes (found 2026-12-26). The rules
# that keep them are in plugins/with-android-proguard.js.
#
#   bash apps/mobile/scripts/check-android-keeps.sh [usage.txt]
#
# usage.txt is R8's own list of what a release build left out.
set -euo pipefail

app=$(cd "$(dirname "$0")/.." && pwd)
usage=${1:-$app/android/app/build/outputs/mapping/release/usage.txt}
[[ -s "$usage" ]] || { echo "FAIL: no R8 list at $usage (build the release first)" >&2; exit 1; }

# A line without a leading space names a class. It ends in ":" when only
# members went; without it the whole class did.
gone=$(awk '
	/^[^ ]/ { class = $0; sub(/:$/, "", class); ours = class ~ /^androidx\.work\.OverwritingInputMerger$|Database_Impl$|^(expo|app\.retrospend)\..*(Worker|TaskWork)$/ }
	ours && (/^[^ ].*[^:]$/ || /^ .*[ .]<init>\(/) { print class }
' "$usage" | sort -u)
if [[ -n "$gone" ]]; then
	echo "FAIL: R8 removed constructors that are called by reflection:" >&2
	echo "$gone" >&2
	exit 1
fi
echo "OK: background work can be created in this build"
