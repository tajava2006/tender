#!/usr/bin/env bash
# Builds the Android app: the core's worker bundle → app assets → APK.
#   android/build.sh                  debug APK
#   android/build.sh install          + adb install -r on the connected device ($ANDROID_SERIAL picks one)
#   android/build.sh release          release APK — signed with the release key when
#                                     ANDROID_KEYSTORE_PATH etc. are set (CI), else the debug key
#   android/build.sh release install  + adb install -r
# -PversionName comes through ORG_GRADLE_PROJECT_versionName (CI sets it from the tag).
set -euo pipefail
cd "$(dirname "$0")"
ROOT=..

VARIANT=debug
INSTALL=
for arg in "$@"; do
  case "$arg" in
    release) VARIANT=release ;;
    install) INSTALL=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"

OUT=app/src/main/assets/web
rm -rf "$OUT"
mkdir -p "$OUT"
# Same tree, same node_modules, same overrides as the desktop: one core.
(cd "$ROOT" && bun build src/host/worker.ts --target browser --format esm --outfile "android/$OUT/worker.js" >/dev/null)
(cd "$ROOT" && bun build src/host/worker_page.ts --target browser --format esm --outfile "android/$OUT/host.js" >/dev/null)
(cd "$ROOT" && bun build src/web/client/qr_scan.ts --target browser --format esm --outfile "android/$OUT/qr-scan.js" >/dev/null)
# The SDK's crypto pins must be one copy (CLAUDE.md, "single instance"). A
# node_modules from before the overrides can keep an old nested copy that the
# lockfile no longer lists — bun install leaves it there, and the bundler takes
# the nearest one. Check what actually went into the bundle.
if grep -Eq '^// node_modules/.+/node_modules/(@noble/curves|@scure/base|@scure/btc-signer)/' "$OUT/worker.js"; then
  echo "worker.js bundles a second copy of a pinned crypto package — rm -rf node_modules && bun install --frozen-lockfile" >&2
  exit 1
fi
cp web/host.html "$OUT/"
cp "$ROOT/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm" "$OUT/"
ls -l "$OUT" | awk 'NR>1 {printf "  %-14s %8.1f KB\n", $9, $5/1024}'

if [[ "$VARIANT" == release ]]; then
  ./gradlew -q assembleRelease
  APK=app/build/outputs/apk/release/app-release.apk
else
  ./gradlew -q assembleDebug
  APK=app/build/outputs/apk/debug/app-debug.apk
fi
ls -lh "$APK" | awk '{print "  " $9 " " $5}'

if [[ -n "$INSTALL" ]]; then
  adb install -r "$APK"
fi
